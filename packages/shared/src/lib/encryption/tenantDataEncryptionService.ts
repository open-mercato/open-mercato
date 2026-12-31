import { notifyDekInvalidated } from './dekInvalidation'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { EntityManager } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { vaultDekCacheExpiresAt, type VaultTenantDek } from '@open-mercato/kms-driver-vault/client'
import type { CacheStrategy } from '@open-mercato/cache'
import {
  TenantDataEncryptionError,
  TenantDataEncryptionErrorCode,
  decryptWithAesGcm,
  encryptWithAesGcm,
  hashForLookup,
  isEncryptedPayloadShape,
  parseEncryptedPayload,
  type AesGcmAadContext,
} from './aes'
import {
  createKmsService,
  resolveEncryptionRetryAfterSeconds,
  resolveReadDeks,
  resolveVaultRecoveryCooldownMs,
  resolveWriteDek,
  type KmsService,
  type TenantDek,
} from './kms'
import { isTenantDataEncryptionEnabled, isEncryptionDebugEnabled, resolveEncryptionUnavailablePolicy } from './toggles'
import { readSelectedKmsDriverId } from './kms-driver'
import { EncryptionUnavailableError, isEncryptionUnavailableError } from './encryptionUnavailableError'
import { assertScopeProvisioningBinding } from './scopeProvisioning'
import { createLogger } from '../logger'
import { tryGetModules } from '../modules/registry'
import {
  isEncryptionMetricsActive,
  recordDekCacheMetric,
  recordDecryptDurationMetric,
  shouldSampleDecryptDuration,
} from './metrics'
import { reportTelemetryError } from '../telemetry/runtime'
import {
  invalidateEncryptionPolicyMemos,
  resolveMemoizedEncryptionPolicy,
  resolveMemoizedEncryptionScopeRows,
  type EncryptionMapRows,
  type KyselyPolicyExecutor,
  type MemoizedEncryptionReadOptions,
  type ResolvedEncryptionPolicy,
} from './policyMemo'
import type { EncryptionKeyScope, ModuleEncryptionMap } from '../../modules/encryption'

const logger = createLogger('shared').child({ component: 'tenant-encryption' })

export type EncryptedFieldRule = {
  field: string
  hashField?: string | null
}

/**
 * Filled in by a decrypt when the caller passes it: `false` when no read key was resolved for the
 * value or an encrypted value is still sealed after every read key, `true` when a key was resolved
 * and everything opened. Left undefined when no decrypt reached key resolution. Once `false`, it stays `false`.
 */
export type DecryptStatus = { readKeyAvailable?: boolean }

/**
 * @internal One row opened by a {@link TenantFieldDecryptor}. `needsSlowPath: true` means a value
 * did not open under the keys this decryptor holds; `finish()` completes that row with a fresh
 * current key (if rotated) and/or the other read keys, matching `decryptEntityPayload`.
 */
export type TenantFieldDecryptResult =
  | { payload: Record<string, unknown>; needsSlowPath: false }
  | { payload: Record<string, unknown>; needsSlowPath: true; finish: () => Promise<Record<string, unknown>> }

/** @internal For one scan only: it holds the keys it resolved, so never cache or share it. */
export type TenantFieldDecryptor = {
  decrypt: (payload: Record<string, unknown>) => TenantFieldDecryptResult
}

type DecryptPlanScope = { entityId: string; tenantId: string | null | undefined; fields: EncryptedFieldRule[] }
type ActiveDecryptPlan =
  | (DecryptPlanScope & { kind: 'kept'; keyId: string | null })
  | (DecryptPlanScope & { kind: 'read-keys'; keyId: string; deks: TenantDek[] })
  | (DecryptPlanScope & { kind: 'no-dek'; keyId: string | null })
  | (DecryptPlanScope & { kind: 'current'; keyId: string; dek: TenantDek })
type EntityDecryptPlan = { kind: 'skip' } | ActiveDecryptPlan
type DecryptTimer = {
  run: (
    target: Record<string, unknown>,
    rules: EncryptedFieldRule[],
    deks: readonly TenantDek[],
    context?: { entityId?: string | null; keyId?: string | null; recordId?: string | null },
  ) => Record<string, unknown>
  record: () => void
  discard: () => void
}

export type EncryptionMapRecord = {
  entityId: string
  keyScope?: EncryptionKeyScope
  fields: EncryptedFieldRule[]
}

type MapCacheKey = {
  entityId: string
  tenantId: string | null
  organizationId: string | null
}

type SqlConnection = {
  execute(sql: string, params?: readonly unknown[]): Promise<unknown>
}

async function queryEncryptionMapsWithKysely(
  trx: KyselyPolicyExecutor,
  params: {
    entityId?: string
    entityIds?: readonly string[]
    tenantId: string | null
    organizationId: string | null
    limit?: number
  },
): Promise<EncryptionMapRows> {
  if (params.entityIds !== undefined && params.entityIds.length === 0) return []
  const entityClause = params.entityId !== undefined
    ? sql`and entity_id = ${params.entityId}`
    : params.entityIds !== undefined
      ? sql`and entity_id in (${sql.join(params.entityIds.map((id) => sql`${id}`))})`
      : sql``
  const scopeClause = params.tenantId == null
    ? params.organizationId == null
      ? sql`tenant_id is null`
      : sql`(tenant_id is null and (organization_id = ${params.organizationId} or organization_id is null))`
    : params.organizationId == null
      ? sql`(tenant_id = ${params.tenantId} or (tenant_id is null and organization_id is null))`
      : sql`((tenant_id = ${params.tenantId} and (organization_id = ${params.organizationId} or organization_id is null)) or (tenant_id is null and organization_id is null))`
  const limitClause = params.limit !== undefined ? sql`limit ${params.limit}` : sql``
  const result = await sql<Record<string, unknown>>`
    select entity_id, tenant_id, organization_id, fields_json
    from encryption_maps
    where is_active = true
      and deleted_at is null
      ${entityClause}
      and ${scopeClause}
    order by organization_id asc, created_at asc, id asc
    ${limitClause}
  `.execute(trx)
  return toMapRows(result.rows)
}

// Mirror the Vault KMS default DEK TTL so a rotated/revoked tenant key is picked
// up by long-lived processes without a restart (#2746). The service-level cache
// previously had no TTL and shadowed the KMS's own 15-minute expiry.
const DEK_CACHE_TTL_MS = 15 * 60 * 1000

function vaultDekDeadline(dek: VaultTenantDek | null): number {
  return dek?.[vaultDekCacheExpiresAt] ?? Infinity
}

function vaultDekIsFresh(dek: TenantDek): boolean {
  const deadline = vaultDekDeadline(dek)
  return deadline === Infinity || Date.now() < deadline
}

let warnedMissingLookupPepper = false

function readScopeId(row: Record<string, unknown>, column: string, property: string): string | null {
  const value = row[column] ?? row[property]
  return value == null ? null : String(value).toLowerCase()
}

function sameScopeId(value: string | null, expected: string | null): boolean {
  return value === (expected == null ? null : expected.toLowerCase())
}

/**
 * Most live map rows one scope read may return. A tenant-wide scope covers every organization of
 * the tenant, so a cap of 10,000 keeps multi-org tenants (e.g. 25–100+ organizations) on a single
 * indexed scope read while pathological tenants still degrade gracefully to per-entity/batched reads.
 */
export const SCOPE_ROWS_LIMIT = 10_000

type MapScope = Pick<MapCacheKey, 'tenantId' | 'organizationId'>

function scopeCacheKey(scope: MapScope): string {
  return ['encmap-scope', scope.tenantId ?? 'null', scope.organizationId ?? 'null'].join(':')
}

function readMapScopeFilter(scope: MapScope): { clause: string; parameters: string[] } {
  if (scope.tenantId == null) {
    if (scope.organizationId == null) {
      return {
        clause: 'tenant_id is null',
        parameters: [],
      }
    }
    return {
      clause: '(tenant_id is null and (organization_id = ? or organization_id is null))',
      parameters: [scope.organizationId],
    }
  }
  if (scope.organizationId == null) {
    return {
      clause: '(tenant_id = ? or (tenant_id is null and organization_id is null))',
      parameters: [scope.tenantId],
    }
  }
  return {
    clause: '((tenant_id = ? and (organization_id = ? or organization_id is null)) or (tenant_id is null and organization_id is null))',
    parameters: [scope.tenantId, scope.organizationId],
  }
}

function toMapRows(rows: unknown): EncryptionMapRows {
  return Array.isArray(rows)
    ? rows.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object')
    : []
}

function rowsOfEntity(rows: EncryptionMapRows, entityId: string): EncryptionMapRows {
  return rows.filter((record) => (record.entity_id ?? record.entityId) === entityId)
}

function cacheKey(key: MapCacheKey): string {
  return [
    'encmap',
    key.entityId.toLowerCase(),
    key.tenantId ?? 'null',
    key.organizationId ?? 'null',
  ].join(':')
}

/**
 * @deprecated Nothing reads this key: encryption policy is resolved from the canonical table and
 * `invalidateMap` no longer publishes a version token. Kept for import compatibility.
 */
export function encryptionMapPolicyVersionCacheKey(entityId: string): string {
  return ['encmap-policy-version', entityId.toLowerCase()].join(':')
}

function debug(event: string, payload: Record<string, unknown>) {
  if (!isEncryptionDebugEnabled()) return
  try {
    logger.debug(event, payload)
  } catch {
    // ignore
  }
}

const toSnakeCase = (value: string): string =>
  value.replace(/([A-Z])/g, '_$1').replace(/__/g, '_').toLowerCase()

const toCamelCase = (value: string): string =>
  value.replace(/_([a-z])/g, (_, c) => c.toUpperCase())

const FIELD_CANDIDATES_CACHE_CAP = 4096
const alternateFieldCandidatesCache = new Map<string, readonly string[]>()

function getAlternateFieldCandidates(key: string): readonly string[] {
  const cached = alternateFieldCandidatesCache.get(key)
  if (cached !== undefined) return cached
  const snake = toSnakeCase(key)
  const camel = toCamelCase(key)
  const alternates: string[] = []
  if (snake !== key) alternates.push(snake)
  if (camel !== key && camel !== snake) alternates.push(camel)
  if (alternateFieldCandidatesCache.size >= FIELD_CANDIDATES_CACHE_CAP) {
    alternateFieldCandidatesCache.clear()
  }
  alternateFieldCandidatesCache.set(key, alternates)
  return alternates
}

function findKey(obj: Record<string, unknown>, key: string): string | null {
  if (Object.prototype.hasOwnProperty.call(obj, key)) return key
  const alternates = getAlternateFieldCandidates(key)
  for (let i = 0; i < alternates.length; i += 1) {
    const candidate = alternates[i]
    if (Object.prototype.hasOwnProperty.call(obj, candidate)) return candidate
  }
  return null
}

/**
 * Decode a decrypted entity-field payload back into its original value.
 *
 * The encrypt path stores raw strings unwrapped and JSON-stringifies non-string
 * values. Blindly running `JSON.parse` on every decrypted value would coerce
 * text columns whose contents happen to be valid JSON primitives — e.g. the
 * string `"123"` — back into numbers/booleans, which then breaks string-typed
 * consumers (see issue #1734). Only restructure the value when the decrypted
 * payload is unambiguously a JSON object or array; otherwise return the raw
 * decrypted string. Numeric/boolean entity columns are not in any current
 * encryption map, so this is backward-compatible.
 *
 * NOTE (issue #1810 follow-up): `decryptFields` no longer calls this helper for
 * entity-field decryption — typed string columns whose contents happen to look
 * like JSON (e.g. a display name `{"a":1}`) must remain raw strings to avoid
 * downstream React-render crashes. Callers that legitimately need the parse
 * (audit-log jsonb columns, custom-field rotation, encryption CLI) MUST invoke
 * `parseDecryptedFieldValue` themselves on the decrypted payload.
 */
export function parseDecryptedFieldValue(decrypted: string): unknown {
  if (decrypted.length === 0) return decrypted
  const first = decrypted[0]
  if (first !== '{' && first !== '[') return decrypted
  try {
    return JSON.parse(decrypted)
  } catch {
    return decrypted
  }
}

function extractRecordId(obj: Record<string, unknown>, explicitRecordId?: string | null): string | null {
  if (typeof explicitRecordId === 'string') {
    const trimmed = explicitRecordId.trim()
    if (trimmed.length > 0) return trimmed
  }
  const raw = obj.id
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw)
  return null
}

function buildFieldAadContext(
  context: { entityId?: string | null; keyId?: string | null; recordId?: string | null } | undefined,
  field: string,
  includeRecordId = true,
): AesGcmAadContext | null {
  if (!context?.entityId && !context?.keyId) return null
  return {
    tenantId: context.keyId ?? null,
    entityId: context.entityId ?? null,
    field,
    recordId: includeRecordId ? (context.recordId ?? null) : null,
  }
}

/**
 * A value is only treated as "already encrypted" when it actually decrypts
 * under the tenant DEK — i.e. the AES-GCM authentication tag verifies. A purely
 * structural envelope shape check is forgeable: attacker-controlled
 * field values (e.g. their own profile email/phone) could impersonate ciphertext
 * to skip encryption-at-rest and the lookup hash entirely (issue #2720).
 *
 * For `v2` envelopes, authentication is additionally bound to the exact AAD context
 * `(tenant/keyId, entityId, field, recordId)` so a ciphertext copied from another
 * entity, field, or record cannot be preserved on write (issue #14953).
 */
function isEncryptedWithDek(value: unknown, dek: TenantDek, aad?: AesGcmAadContext | null): boolean {
  const parsed = parseEncryptedPayload(value)
  if (!parsed) return false
  if (parsed.version === 'v2') {
    if (!aad) return false
    return decryptWithAesGcm(value as string, dek.key, { aad }) !== null
  }
  return decryptWithAesGcm(value as string, dek.key) !== null
}

/**
 * Guard the encrypt path against re-wrapping ciphertext this process cannot open.
 *
 * Called only after {@link isEncryptedWithDek} has already said "not sealed under the
 * current DEK". At that point a structurally well-formed envelope means one of two things:
 * genuine ciphertext under some other key, or a length-valid forgery — the shape check is
 * length-based, not content-based, so any length-correct string qualifies, not just a
 * byte-exact match against something real. Both must stop the write — the first because
 * nesting envelopes silently destroys recoverable data, the second because rejecting it is
 * strictly safer than persisting attacker-chosen bytes.
 *
 * The field name is safe to report (it comes from the encryption map, not user input); the
 * value never is, so it stays out of both the error message and the log.
 */
type ProcessSealReceipt = {
  entityId: string
  field: string
  keyId: string
  recordId: string | null
  expiresAt: number
}

const MAX_PROCESS_SEAL_RECEIPTS = 2048
const PROCESS_SEAL_RECEIPT_TTL_MS = 60_000
const recentProcessSeals = new Map<string, ProcessSealReceipt>()

function recordProcessSealReceipt(ciphertext: string, receipt: Omit<ProcessSealReceipt, 'expiresAt'>): void {
  const now = Date.now()
  if (recentProcessSeals.has(ciphertext)) {
    recentProcessSeals.delete(ciphertext)
  } else if (recentProcessSeals.size >= MAX_PROCESS_SEAL_RECEIPTS) {
    for (const [k, existing] of recentProcessSeals) {
      if (existing.expiresAt <= now) recentProcessSeals.delete(k)
      if (recentProcessSeals.size < MAX_PROCESS_SEAL_RECEIPTS) break
    }
    if (recentProcessSeals.size >= MAX_PROCESS_SEAL_RECEIPTS) {
      const oldest = recentProcessSeals.keys().next().value
      if (oldest !== undefined) recentProcessSeals.delete(oldest)
    }
  }
  recentProcessSeals.set(ciphertext, { ...receipt, expiresAt: now + PROCESS_SEAL_RECEIPT_TTL_MS })
}

/**
 * @internal Checks whether `ciphertext` was freshly sealed in this process by
 * `TenantDataEncryptionService.encryptEntityPayload` for the exact `(entityId, field, keyId)`
 * scope (and matching `recordId` or unbound `recordId: null` awaiting ORM flush).
 */
export function hasMatchingProcessSealReceipt(
  ciphertext: unknown,
  expected: { entityId?: string | null; field: string; keyId?: string | null; recordId?: string | null },
): boolean {
  if (typeof ciphertext !== 'string') return false
  const receipt = recentProcessSeals.get(ciphertext)
  if (!receipt) return false
  if (receipt.expiresAt <= Date.now()) {
    recentProcessSeals.delete(ciphertext)
    return false
  }
  if (!expected.entityId || !expected.keyId) return false
  if (receipt.entityId !== expected.entityId) return false
  if (toSnakeCase(receipt.field) !== toSnakeCase(expected.field)) return false
  if (receipt.keyId !== expected.keyId) return false
  if (receipt.recordId !== null && receipt.recordId !== (expected.recordId ?? null)) return false
  return true
}

/**
 * @internal Consumes (single-use) a matching in-process seal receipt so a pre-sealed
 * ciphertext accepted on ORM update cannot be replayed into another record.
 */
export function consumeProcessSealReceipt(
  ciphertext: unknown,
  expected: { entityId?: string | null; field: string; keyId?: string | null; recordId?: string | null },
): ProcessSealReceipt | null {
  if (!hasMatchingProcessSealReceipt(ciphertext, expected) || typeof ciphertext !== 'string') return null
  const receipt = recentProcessSeals.get(ciphertext) ?? null
  recentProcessSeals.delete(ciphertext)
  return receipt
}

function assertNotSealedUnderAnotherKey(value: unknown, field: string): void {
  if (!isEncryptedPayloadShape(value)) return
  logger.error('Refusing to re-encrypt a value sealed under a different key', { field })
  throw new TenantDataEncryptionError(
    TenantDataEncryptionErrorCode.WRONG_KEY,
    `[internal] Field "${field}" already holds an encrypted payload that does not decrypt under the current tenant DEK. `
      + 'Encrypting it again would produce an unreadable nested envelope. '
      + 'Complete the key rotation for this tenant (set TENANT_DATA_ENCRYPTION_OLD_KEY, then run '
      + 'mercato entities rotate-encryption-key) '
      + 'or restore the DEK that sealed it before writing this record again.',
  )
}

function isSealedField(payload: Record<string, unknown>, field: string): boolean {
  const key = findKey(payload, field)
  return key !== null && isEncryptedPayloadShape(payload[key])
}

function isUnopenedEnvelope(
  decrypted: Record<string, unknown>,
  original: Record<string, unknown>,
  field: string,
): boolean {
  const key = findKey(decrypted, field)
  if (!key) return false
  const value = decrypted[key]
  return value === original[key] && isEncryptedPayloadShape(value)
}

function isSealedUnderAnotherKey(
  payload: Record<string, unknown>,
  field: string,
  dek: TenantDek,
  aad?: AesGcmAadContext | null,
): boolean {
  const key = findKey(payload, field)
  if (!key) return false
  const value = payload[key]
  return isEncryptedPayloadShape(value) && !isEncryptedWithDek(value, dek, aad)
}

function normalizeEncryptedFieldRules(
  fields: readonly { field?: unknown; hashField?: unknown }[] | null | undefined,
): EncryptedFieldRule[] {
  if (!Array.isArray(fields)) return []
  const rules: EncryptedFieldRule[] = []
  for (const rule of fields) {
    if (!rule || typeof rule !== 'object') continue
    const field = rule.field
    if (typeof field !== 'string' || field.trim().length === 0) continue
    rules.push({ field, hashField: typeof rule.hashField === 'string' ? rule.hashField : null })
  }
  return rules
}

function normalizeEncryptedFieldNames(fields: readonly { field?: unknown }[] | null | undefined): string[] {
  return normalizeEncryptedFieldRules(fields).map((rule) => rule.field)
}

/**
 * Union of field rules, first declaration wins on the field name. A later duplicate only
 * contributes its `hashField` when the winning rule declares none, so merging an organization-scoped
 * map into a tenant-wide one never silently retargets an existing lookup-hash column.
 */
function mergeEncryptedFieldRules(groups: readonly EncryptedFieldRule[][]): EncryptedFieldRule[] {
  const merged: EncryptedFieldRule[] = []
  const byField = new Map<string, EncryptedFieldRule>()
  for (const group of groups) {
    for (const rule of group) {
      const existing = byField.get(rule.field)
      if (!existing) {
        const copy: EncryptedFieldRule = { field: rule.field, hashField: rule.hashField ?? null }
        byField.set(rule.field, copy)
        merged.push(copy)
        continue
      }
      if (!existing.hashField && rule.hashField) existing.hashField = rule.hashField
    }
  }
  return merged
}

function readEncryptedFieldsJson(row: Record<string, unknown>): EncryptedFieldRule[] {
  const raw = row.fields_json ?? row.fieldsJson
  if (Array.isArray(raw)) return raw as EncryptedFieldRule[]
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed as EncryptedFieldRule[] : []
    } catch {
      return []
    }
  }
  return []
}

/**
 * The KMS key id an encryption map's payloads are sealed under: a system-scoped map
 * uses a per-entity key that exists before any tenant does, everything else uses the
 * tenant's own key. Exported so callers that need to probe key availability without
 * encrypting (the encryption CLIs) derive the same id instead of re-spelling the
 * `system:` convention (#5950).
 */
export function resolveEncryptionKeyId(
  entityId: string,
  keyScope: EncryptionKeyScope | undefined,
  tenantId: string | null | undefined
): string | null {
  return keyScope === 'system' ? `system:${entityId}` : tenantId ?? null
}

/**
 * Runs a map lookup on an EntityManager rather than on `em.getConnection()`.
 *
 * `AbstractSqlConnection.execute` falls back to the pool whenever it is handed no
 * transaction context, so the connection-level call takes a SECOND pooled
 * connection while the caller already holds one for its open write transaction.
 * Policy resolution is not cached across units of work and runs for every
 * encrypt/decrypt decision that misses the per-unit-of-work memo, so under
 * concurrency every in-flight write waits on a connection that only another
 * waiting write could release — the pool deadlocks at `DB_POOL_MAX` and never
 * recovers. `SqlEntityManager.execute` forwards `getTransactionContext()`, so the
 * lookup reuses the caller's own connection, provided callers hand in the
 * EntityManager that owns the transaction (the flush subscriber passes
 * `args.em`). Reading the policy inside that transaction is also what an atomic,
 * transaction-aware map write needs.
 */
function getSqlExecutor(em: EntityManager): SqlConnection | null {
  const candidate = em as unknown as { execute?: unknown }
  if (typeof candidate.execute !== 'function') return null
  return candidate as unknown as SqlConnection
}

export type RequireWriteDekOptions = {
  /** `false` previews: never throws for a missing key and never provisions one. Persisting paths must not pass it. */
  createIfMissing?: boolean
  /** The value is an explicitly flagged secret: a missing key always rejects, whatever the policy. */
  secret?: boolean
  /**
   * The key id is brand new (a tenant being created): while the KMS is healthy, provision the key
   * before looking it up, so a KMS with a fallback key (Vault with the env fallback key) stores the
   * tenant's own key instead of answering the derived fallback key. Ignored for a preview. Only for
   * the paths that create a tenant; ordinary writes must not pass it.
   */
  provisionFirst?: boolean
}

export type WriteDecision = {
  /** Encrypted field names of the row's map, resolved regardless of runtime KMS health. */
  fields: string[]
  keyId: string | null
  /** The key the write seals under; `null` when no write key is available (or none is needed). */
  writeDek: TenantDek | null
}

type WriteDekPin = { keyId: string; dek: TenantDek | null; revoked: boolean }
type WriteDekPinScope = ReadonlyMap<string, WriteDekPin>

const writeDekPinStorageKey = Symbol.for('open-mercato.encryption.write-dek-pins')
const pinRegistry = globalThis as typeof globalThis & {
  [writeDekPinStorageKey]?: AsyncLocalStorage<WriteDekPinScope>
}
const writeDekPins = (pinRegistry[writeDekPinStorageKey] ??= new AsyncLocalStorage<WriteDekPinScope>())

function readActiveWriteDekPin(keyId: string): WriteDekPin | null {
  const pin = writeDekPins.getStore()?.get(keyId)
  return pin && !pin.revoked ? pin : null
}

type KeptSealedReads = { driverOutage: boolean }

const keptSealedReadsStorageKey = Symbol.for('open-mercato.encryption.kept-sealed-reads')
const keptSealedReadsRegistry = globalThis as typeof globalThis & {
  [keptSealedReadsStorageKey]?: AsyncLocalStorage<KeptSealedReads>
}
const keptSealedReads = (keptSealedReadsRegistry[keptSealedReadsStorageKey] ??= new AsyncLocalStorage<KeptSealedReads>())

/**
 * Runs `fn` so that a read whose key is unavailable keeps the stored value instead of failing with
 * `EncryptionUnavailableError`. Only for staff identity checks that never
 * show an encrypted field's plaintext (they match the e-mail by its hash), so they keep working
 * during a key outage while every other read of the same rows still fails closed.
 *
 * `driverOutage: true` also keeps the stored value when a selected KMS driver throws (D27, D32);
 * the session check and the session refresh use it so a signed-in user keeps a working session.
 * Without it a driver outage still fails the read, so staff login answers its generic error (D43).
 */
export function runWithSealedReadsKept<T>(fn: () => Promise<T>, options?: { driverOutage?: boolean }): Promise<T> {
  const current = keptSealedReads.getStore()
  const driverOutage = options?.driverOutage === true || current?.driverOutage === true
  return keptSealedReads.run({ driverOutage }, fn)
}

/** True inside a `runWithSealedReadsKept` scope. */
export function areSealedReadsKept(): boolean {
  return keptSealedReads.getStore() !== undefined
}

/**
 * True when an `EncryptionUnavailableError` thrown by a key lookup should leave the stored value in
 * place: inside a `runWithSealedReadsKept` scope opened with `driverOutage: true`.
 */
export function isUnavailableKeyLookupKept(err: unknown): boolean {
  return keptSealedReads.getStore()?.driverOutage === true && isEncryptionUnavailableError(err)
}

/** True when a `runWithPinnedWriteDek` scope for `keyId` is active in the current async context. */
export function hasActiveWriteDekPin(keyId: string | null | undefined): boolean {
  return Boolean(keyId && readActiveWriteDekPin(keyId))
}

function isUsableDek(dek: TenantDek | null | undefined): dek is TenantDek {
  return Boolean(dek) && typeof dek!.key === 'string' && Buffer.from(dek!.key, 'base64').byteLength === 32
}

function isKmsDriverSelected(): boolean {
  try {
    return readSelectedKmsDriverId() !== null
  } catch {
    return true
  }
}

function encryptionRetryAfterSeconds(): number | null {
  return resolveEncryptionRetryAfterSeconds()
}

const PLAINTEXT_WRITE_WARN_CAP = 5000
const plaintextWriteWarnings = new Set<string>()

function warnPlaintextWrite(keyId: string): void {
  if (plaintextWriteWarnings.has(keyId)) return
  if (plaintextWriteWarnings.size >= PLAINTEXT_WRITE_WARN_CAP) {
    const oldest = plaintextWriteWarnings.values().next().value
    if (oldest !== undefined) plaintextWriteWarnings.delete(oldest)
  }
  plaintextWriteWarnings.add(keyId)
  logger.warn('Tenant data is written as plaintext because no encryption key is available', {
    keyId,
    policy: 'plaintext',
    hint: 'Restore access to the key store; OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext stores encrypted fields unencrypted while no key is available.',
  })
}

/** Test seam for the process-global plaintext-write warning throttle. */
export function resetPlaintextWriteWarningsForTests(): void {
  plaintextWriteWarnings.clear()
}

/**
 * @internal The answer of every write-key resolver when no usable key was found and the write is not a
 * preview: throws `EncryptionUnavailableError` (cause kept) for a `secret` value, a strict provider, a
 * selected KMS driver or under `reject`; otherwise logs the throttled plaintext warning and returns
 * `null`. Shared by `requireWriteDek` and the replacement-service bridge in `serviceKeys.ts`.
 */
export function answerMissingWriteDek(
  keyId: string,
  options: RequireWriteDekOptions | undefined,
  cause: unknown,
  strict = false,
): null {
  if (options?.secret || strict || isKmsDriverSelected() || resolveEncryptionUnavailablePolicy() === 'reject') {
    debug('⛔️ write.reject.no-dek', { keyId })
    if (isEncryptionUnavailableError(cause)) throw cause
    throw new EncryptionUnavailableError({ cause, retryAfterSeconds: encryptionRetryAfterSeconds() })
  }
  warnPlaintextWrite(keyId)
  return null
}

/** @internal Clears the plaintext-write warning throttle for `keyId` once a write found a key again. */
export function forgetPlaintextWriteWarning(keyId: string): void {
  plaintextWriteWarnings.delete(keyId)
}

/** @internal A key a write may seal under: a base64 string that decodes to 32 bytes. */
export function isUsableWriteDek(dek: TenantDek | null | undefined): dek is TenantDek {
  return isUsableDek(dek)
}

type ReadDekList = {
  currentKey: string | null
  deks: TenantDek[]
  expiresAt: number
  /** The key the KMS held as current right after a listing made with no current key in hand. */
  held?: TenantDek
  /**
   * The listing was made with no current key in hand and its own key lookup failed (the key store
   * refused, misrouted or did not answer) rather than answering that the key is absent. Later reads
   * in this process treat the current key as unavailable until the entry expires (one cooldown),
   * whatever the health of their own per-request KMS (D49, D55).
   */
  unavailable?: true
}
type StrictWriteEntry = { dek: TenantDek } | { absentUntil: number }
type ListedReadDeks = { deks: TenantDek[]; unavailable: boolean }
type PendingReadDekList = { currentKey: string | null; deks: Promise<ListedReadDeks | null> }

const EMPTY_SERIALIZED_VALUES = new Set(['', '{}', '[]'])

function carriesContent(value: unknown): boolean {
  if (value === null || value === undefined) return false
  if (typeof value === 'string') return !EMPTY_SERIALIZED_VALUES.has(value.trim())
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object' && !(value instanceof Date) && !Buffer.isBuffer(value)) return Object.keys(value).length > 0
  return true
}

export class TenantDataEncryptionService {
  private static globalDekCache = new Map<string, TenantDek>()
  private static globalInflightDeks = new Map<string, Promise<TenantDek | null>>()
  private static globalReadDekLists = new Map<string, ReadDekList>()
  private static globalInflightReadDekLists = new Map<string, PendingReadDekList>()
  private static globalStrictWriteDeks = new Map<string, StrictWriteEntry>()
  private static globalInflightStrictWriteDeks = new Map<string, Promise<TenantDek | null>>()
  static readonly #originalDecryptEntityPayload = TenantDataEncryptionService.prototype.decryptEntityPayload
  private readonly kms: KmsService
  private readonly strictWriteDeks: Map<string, StrictWriteEntry>
  private readonly inflightStrictWriteDeks: Map<string, Promise<TenantDek | null>>
  private readonly dekCache: Map<string, TenantDek>
  private readonly inflightDeks: Map<string, Promise<TenantDek | null>>
  private readonly readDekLists: Map<string, ReadDekList>
  private readonly inflightReadDekLists: Map<string, PendingReadDekList>
  private readonly systemDefaultMaps: Map<string, ModuleEncryptionMap>
  private readonly strictProvider: boolean
  private readonly keyedHashFields = new Map<string, Set<string>>()

  constructor(
    private em: EntityManager,
    opts?: {
      /** Accepted for compatibility; encryption policy is never cached across units of work. */
      cache?: CacheStrategy
      kms?: KmsService
      /** Keep explicitly pinned providers separate from other process-local KMS caches. */
      isolatedKeyCache?: boolean
      /**
       * Set only by key rotation: KMS errors propagate unchanged (not wrapped as
       * `EncryptionUnavailableError`) and a missing write key always rejects, whatever
       * `OM_ENCRYPTION_UNAVAILABLE_POLICY` says, so the service never writes plaintext. Passing
       * `kms` alone does not make a service strict.
       */
      strictProvider?: boolean
      defaultEncryptionMaps?: readonly ModuleEncryptionMap[]
    }
  ) {
    this.kms = opts?.kms ?? createKmsService()
    this.strictProvider = opts?.strictProvider === true
    this.dekCache = opts?.isolatedKeyCache ? new Map() : TenantDataEncryptionService.globalDekCache
    this.inflightDeks = opts?.isolatedKeyCache ? new Map() : TenantDataEncryptionService.globalInflightDeks
    this.readDekLists = opts?.isolatedKeyCache ? new Map() : TenantDataEncryptionService.globalReadDekLists
    this.inflightReadDekLists = opts?.isolatedKeyCache ? new Map() : TenantDataEncryptionService.globalInflightReadDekLists
    this.strictWriteDeks = opts?.isolatedKeyCache ? new Map() : TenantDataEncryptionService.globalStrictWriteDeks
    this.inflightStrictWriteDeks = opts?.isolatedKeyCache ? new Map() : TenantDataEncryptionService.globalInflightStrictWriteDeks
    const declaredMaps = opts?.defaultEncryptionMaps ?? tryGetModules()?.flatMap((module) => module.defaultEncryptionMaps ?? []) ?? []
    for (const map of declaredMaps) {
      const keyedFields = map.fields.flatMap((rule) => rule.requireKeyedHash && rule.hashField ? [toSnakeCase(rule.hashField)] : [])
      if (keyedFields.length) this.keyedHashFields.set(map.entityId, new Set(keyedFields))
    }
    this.systemDefaultMaps = new Map(
      declaredMaps
        .filter((map) => map.keyScope === 'system')
        .map((map) => [map.entityId, map]),
    )
  }

  isEnabled(): boolean {
    return isTenantDataEncryptionEnabled() && this.kms.isHealthy()
  }

  /**
   * Whether a value of `keyId` that is still sealed after every read key was left sealed because
   * the key is unavailable right now, rather than because no key ever opens it. True when the KMS
   * is unhealthy and holds no key for `keyId`, or when the KMS can list several read keys (Vault with
   * an env fallback key) and holds no cached key for `keyId` (with Vault down, a cold tenant gets only
   * the derived key, which does not open Vault-sealed values). A key in the strict write map counts
   * as held, like a cached one. A healthy KMS of that kind that has no
   * key for `keyId` answers true too, so a value it cannot open fails closed rather than being shown.
   * A healthy KMS with a key cache and no listing (Vault alone) answers true when neither it nor this
   * service holds a current key for `keyId` (the tenant key is deleted or destroyed, D73); a current
   * key this service resolved counts as in hand (D32). The strict write resolver keeps that rule
   * (D49): with no key in hand a value still sealed fails closed whether the tenant key is deleted
   * or absent, on a healthy Vault too; plaintext values are unaffected. D57 only bounds how often a
   * read asks Vault for a tenant without a key, not the read outcome. A selected driver throws instead, and a
   * `strictProvider` service never answers true. A KMS without `getCachedTenantDek` (a custom KMS,
   * the env key alone) answers true only while unhealthy. Under the strict write resolver it also
   * answers true while this process remembers a failed read-key listing for `keyId` (one cooldown),
   * because a per-request KMS that served that remembered listing never contacted the key store
   * and still reports healthy.
   */
  isReadKeyUnavailable(keyId: string | null | undefined): boolean {
    if (!keyId || this.strictProvider || !isTenantDataEncryptionEnabled()) return false
    if (this.kms.readKeyListingIsComplete === true) return false
    if (this.getHeldCurrentDek(keyId)) return false
    if (!this.kms.isHealthy()) return true
    if (this.usesStrictWriteKeys() && this.remembersUnavailableListing(keyId)) return true
    if (typeof this.kms.getCachedTenantDek !== 'function') return false
    if (typeof this.kms.getTenantReadDeks === 'function') return true
    const resolved = this.dekCache.get(keyId)
    return !resolved || this.isDekExpired(resolved)
  }

  /**
   * The answer of a read that found an encrypted field still sealed: when the key is unavailable
   * (`isReadKeyUnavailable`) it throws `EncryptionUnavailableError`, so the stored ciphertext is never
   * handed out. `OM_ENCRYPTION_UNAVAILABLE_POLICY` covers writes only and does not change this. Inside
   * `runWithSealedReadsKept`, and for a value no available key opens, the caller keeps the stored value.
   */
  assertSealedReadAllowed(keyId: string | null | undefined): void {
    if (areSealedReadsKept()) return
    if (!this.isReadKeyUnavailable(keyId)) return
    debug('⛔️ read.reject.no-dek', { keyId })
    throw new EncryptionUnavailableError({ retryAfterSeconds: encryptionRetryAfterSeconds() })
  }

  private isDekExpired(dek: TenantDek): boolean {
    return !vaultDekIsFresh(dek) || Date.now() - dek.fetchedAt > DEK_CACHE_TTL_MS
  }

  /**
   * @deprecated Use `getReadDeks(keyId)` to decrypt and `getWriteDek(keyId)` to choose the key a
   * write seals under. Kept with today's results (the legacy key selection and cache); removal no
   * earlier than 0.14.0. Entity-field encrypt/decrypt, `getReadDeks`, `getWriteDek` and
   * `getCurrentReadDek` all resolve the current key through this method, so a subclass override
   * keeps applying to them.
   * earliest-removal=0.14.0
   */
  async getDek(tenantId: string | null | undefined): Promise<TenantDek | null> {
    return this.getLegacyDek(tenantId)
  }

  /**
   * The one key a write for `keyId` may seal under. Never provisions a key: a tenant without a DEK
   * gets `null`. While the KMS is unhealthy it answers from the key caches only and never calls the
   * KMS. A throwing lookup propagates as `EncryptionUnavailableError` (the original as `cause`).
   * With a KMS that resolves strict write keys (Vault configured) it answers from the strict map,
   * then the KMS cache, then one strict lookup, and never returns the env-derived key; a tenant
   * without a Vault key is remembered as absent for `VAULT_RECOVERY_COOLDOWN_MS` (D57). Otherwise,
   * and for a subclass that overrides `getDek` (D54), it is the legacy selection.
   */
  async getWriteDek(keyId: string | null | undefined): Promise<TenantDek | null> {
    if (!keyId) return null
    if (this.usesStrictWriteKeys()) return this.lookupStrictWriteDek(keyId, false)
    return this.lookupCurrentDek(keyId)
  }

  /**
   * @internal The current key of `keyId` this process already holds, without a KMS request: with the
   * strict write resolver the strict map, the KMS cache, then the key the KMS held after the last
   * read-key listing; otherwise the KMS cache. `null` when no current key is in hand. Readers that
   * build their own per-request `KmsService` count it as "the current key is in hand" and add it to
   * their read keys, because the process-wide key maps are the service's (D55).
   */
  getHeldCurrentDek(keyId: string | null | undefined): TenantDek | null {
    if (!keyId) return null
    if (this.usesStrictWriteKeys()) {
      const strict = this.readStrictWriteEntry(keyId)
      if (strict && 'dek' in strict) return strict.dek
    }
    const cached = this.kms.getCachedTenantDek?.(keyId) ?? null
    if (cached) return cached
    if (!this.usesStrictWriteKeys()) return null
    const listed = this.readDekLists.get(keyId)
    return listed?.held && Date.now() < listed.expiresAt ? listed.held : null
  }

  /** @internal Test seam: clears the process-wide key maps every service without `isolatedKeyCache` shares. */
  static resetProcessKeyCachesForTests(): void {
    TenantDataEncryptionService.globalDekCache.clear()
    TenantDataEncryptionService.globalInflightDeks.clear()
    TenantDataEncryptionService.globalReadDekLists.clear()
    TenantDataEncryptionService.globalInflightReadDekLists.clear()
    TenantDataEncryptionService.globalStrictWriteDeks.clear()
    TenantDataEncryptionService.globalInflightStrictWriteDeks.clear()
  }

  private usesStrictWriteKeys(): boolean {
    return typeof this.kms.resolveTenantWriteDek === 'function' && !this.usesOverriddenGetDek()
  }

  isKmsConfigured(): boolean {
    if (this.kms.isConfigured?.() === false) return false
    if (typeof this.kms.describeMode === 'function' && this.kms.describeMode() === 'none') return false
    return true
  }

  private readStrictWriteEntry(keyId: string): StrictWriteEntry | null {
    const entry = this.strictWriteDeks.get(keyId)
    if (!entry) return null
    const expired = 'dek' in entry ? this.isDekExpired(entry.dek) : Date.now() >= entry.absentUntil
    if (!expired) return entry
    this.strictWriteDeks.delete(keyId)
    return null
  }

  /**
   * The strict write key (Proposed Solution 2): a key the process holds (`getHeldCurrentDek`: the
   * strict map, the KMS cache, the Vault key the KMS held after a read-key listing; a key found outside
   * the strict map is recorded there, because the KMS may live one request, D55), then the KMS's
   * `resolveTenantWriteDek`, which never yields the env-derived key and sends no request while its
   * breaker is open. A remembered `absent` answers `null` without a request unless `createIfMissing`
   * is set (D66); a KMS that reports it is not configured (Vault without its token) leaves no
   * `absent` entry (3c.2); a successful create replaces it. Concurrent lookups of one key id share one
   * request. A throw is wrapped as `EncryptionUnavailableError` unless the service is a
   * `strictProvider` service.
   */
  private async lookupStrictWriteDek(keyId: string, createIfMissing: boolean): Promise<TenantDek | null> {
    const entry = this.readStrictWriteEntry(keyId)
    if (entry && 'dek' in entry) {
      recordDekCacheMetric('service', 'hit')
      return entry.dek
    }
    const held = this.getHeldCurrentDek(keyId)
    if (held) {
      recordDekCacheMetric('service', 'hit')
      this.strictWriteDeks.set(keyId, { dek: held })
      return held
    }
    if (entry && !createIfMissing) {
      recordDekCacheMetric('service', 'hit')
      debug('🔎 dek.strict.absent-remembered', { tenantId: keyId })
      return null
    }
    const inflightKey = `${createIfMissing ? 'create' : 'lookup'}:${keyId}`
    const pending = this.inflightStrictWriteDeks.get(inflightKey)
    if (pending) {
      recordDekCacheMetric('service', 'coalesced')
      return pending
    }
    recordDekCacheMetric('service', 'miss')
    const resolution: Promise<TenantDek | null> = this.resolveStrictWriteDek(
      keyId,
      createIfMissing,
      () => this.inflightStrictWriteDeks.get(inflightKey) === resolution,
    )
    this.inflightStrictWriteDeks.set(inflightKey, resolution)
    try {
      return await resolution
    } finally {
      if (this.inflightStrictWriteDeks.get(inflightKey) === resolution) this.inflightStrictWriteDeks.delete(inflightKey)
    }
  }

  private async resolveStrictWriteDek(
    keyId: string,
    createIfMissing: boolean,
    isCurrent: () => boolean,
  ): Promise<TenantDek | null> {
    let dek: TenantDek | null
    try {
      dek = await resolveWriteDek(this.kms, keyId, { createIfMissing })
    } catch (err) {
      debug('⛔️ dek.strict.failed', { tenantId: keyId })
      if (this.strictProvider || isEncryptionUnavailableError(err)) throw err
      throw new EncryptionUnavailableError({ cause: err, retryAfterSeconds: encryptionRetryAfterSeconds() })
    }
    if (!isCurrent()) {
      throw new EncryptionUnavailableError({ retryAfterSeconds: encryptionRetryAfterSeconds() })
    }
    if (dek) {
      debug(createIfMissing ? '✅ dek.strict.resolved-or-created' : '✅ dek.strict.hit', { tenantId: keyId })
      this.strictWriteDeks.set(keyId, { dek })
      return dek
    }
    const settled = this.readStrictWriteEntry(keyId)
    if (settled && 'dek' in settled) return settled.dek
    if (this.kms.isConfigured?.() === false) {
      debug('🔎 dek.strict.not-configured', { tenantId: keyId })
      return null
    }
    debug('🔎 dek.strict.absent', { tenantId: keyId })
    this.strictWriteDeks.set(keyId, { absentUntil: Date.now() + resolveVaultRecoveryCooldownMs() })
    return null
  }

  /**
   * The only place that decides what a write does when no key is available. Returns the key the
   * write seals under, or `null` when the value is stored as is: encryption off, no key id, a
   * preview (`createIfMissing: false`) without a usable key, or no key under the `plaintext`
   * policy. Without a key it throws `EncryptionUnavailableError` (503, `Retry-After`) under
   * `reject`, for `secret` values, under a selected KMS driver and for a `strictProvider` service.
   *
   * It reads the key cache before the KMS health flag, so a tenant with a cached key keeps
   * encrypting while the instance is unhealthy, and makes no KMS call on a miss while unhealthy.
   * A lookup that throws counts as "no key available" and never provisions. Inside a
   * `runWithPinnedWriteDek` scope for `keyId` it answers from the pin. With `provisionFirst` it
   * provisions once, before the lookup, while the KMS is healthy; everything else is unchanged.
   */
  async requireWriteDek(
    keyId: string | null | undefined,
    options?: RequireWriteDekOptions,
  ): Promise<TenantDek | null> {
    if (!isTenantDataEncryptionEnabled() || !keyId) return null
    const pin = this.strictProvider ? null : readActiveWriteDekPin(keyId)
    if (pin && (pin.dek || !options?.secret)) return pin.dek
    const preview = options?.createIfMissing === false
    if (this.usesStrictWriteKeys()) return this.requireStrictWriteDek(keyId, options, preview)
    let cause: unknown
    let dek: TenantDek | null = null
    const provisionFirst = options?.provisionFirst === true && !preview && this.kms.isHealthy()
    let provisionCause: unknown
    if (provisionFirst) {
      try {
        await this.provisionDek(keyId)
      } catch (err) {
        if (this.strictProvider) throw err
        provisionCause = err
      }
    }
    try {
      dek = await this.lookupCurrentDek(keyId)
    } catch (err) {
      if (this.strictProvider) throw err
      cause = err
    }
    if (dek === null && cause === undefined) cause = provisionCause
    const found = dek !== null
    if (!isUsableDek(dek)) dek = null
    if (!found && cause === undefined && !preview && !provisionFirst && this.kms.isHealthy()) {
      try {
        dek = await this.provisionDek(keyId)
      } catch (err) {
        if (this.strictProvider) throw err
        cause = err
      }
      if (!isUsableDek(dek)) dek = null
    }
    if (dek) {
      forgetPlaintextWriteWarning(keyId)
      return dek
    }
    if (preview) return null
    return answerMissingWriteDek(keyId, options, cause, this.strictProvider)
  }

  async provisionNewScopeDek(keyId: string): Promise<TenantDek | null> {
    if (!isTenantDataEncryptionEnabled()) return null
    if (!this.kms.provisionNewScopeDek) return this.requireWriteDek(keyId, { provisionFirst: true })
    try {
      if (this.kms.scopeProvisioningIdentity) {
        await assertScopeProvisioningBinding(this.em, this.kms.scopeProvisioningIdentity)
      }
      return await this.kms.provisionNewScopeDek(keyId)
    } catch (error) {
      return answerMissingWriteDek(keyId, { secret: true }, error, this.strictProvider)
    }
  }

  /**
   * `requireWriteDek` under the strict write resolver: one lookup that provisions the Vault key when
   * Vault answers that it is absent (a preview never provisions). `provisionFirst` needs no own step,
   * because the lookup can never return the env-derived key (D65).
   */
  private async requireStrictWriteDek(
    keyId: string,
    options: RequireWriteDekOptions | undefined,
    preview: boolean,
  ): Promise<TenantDek | null> {
    let cause: unknown
    let dek: TenantDek | null = null
    try {
      dek = await this.lookupStrictWriteDek(keyId, !preview)
    } catch (err) {
      if (this.strictProvider) throw err
      cause = err
    }
    if (!isUsableDek(dek)) dek = null
    if (dek) {
      forgetPlaintextWriteWarning(keyId)
      return dek
    }
    if (preview) return null
    return answerMissingWriteDek(keyId, options, cause, this.strictProvider)
  }

  /**
   * Runs `fn` with the write key of `keyId` pinned: `requireWriteDek` is answered once, before `fn`,
   * and every `requireWriteDek(keyId)` inside `fn` (awaited work included) returns that answer
   * without a cache or KMS lookup, even if the key becomes unavailable meanwhile. Under `reject`
   * with no key it throws before `fn` runs; under `plaintext` the pin holds "no key".
   *
   * A call for a key id that already has an active pin in the current async context joins it and
   * does not revoke it. The opener revokes the pin when `fn` settles, so work started inside `fn`
   * and not awaited resolves its own key afterwards.
   */
  async runWithPinnedWriteDek<T>(keyId: string | null | undefined, fn: () => Promise<T> | T): Promise<T> {
    if (!isTenantDataEncryptionEnabled() || !keyId || readActiveWriteDekPin(keyId)) return await fn()
    const dek = await this.requireWriteDek(keyId)
    const pin: WriteDekPin = { keyId, dek, revoked: false }
    const scope = new Map(writeDekPins.getStore() ?? [])
    scope.set(keyId, pin)
    try {
      return await writeDekPins.run(scope, fn)
    } finally {
      pin.revoked = true
      pin.dek = null
    }
  }

  private usesOverriddenGetDek(): boolean {
    return this.getDek !== TenantDataEncryptionService.prototype.getDek
  }

  /**
   * The current key for `keyId`, cache-only while the KMS is unhealthy: the service cache, then the
   * KMS's own cache, never a live KMS call. A subclass that overrides `getDek` keeps applying. A
   * throw is wrapped as `EncryptionUnavailableError` unless the service is a `strictProvider` service.
   */
  private async lookupCurrentDek(keyId: string): Promise<TenantDek | null> {
    try {
      if (this.usesOverriddenGetDek()) return await this.getDek(keyId)
      const cached = this.dekCache.get(keyId)
      if (cached && !this.isDekExpired(cached)) {
        recordDekCacheMetric('service', 'hit')
        return cached
      }
      if (!this.kms.isHealthy()) {
        const held = this.kms.getCachedTenantDek?.(keyId) ?? null
        recordDekCacheMetric('service', held ? 'hit' : 'miss')
        debug(held ? '✅ dek.cache-only.hit' : '🔎 dek.cache-only.miss', { tenantId: keyId })
        return held
      }
      return await this.getLegacyDek(keyId)
    } catch (err) {
      if (this.strictProvider || isEncryptionUnavailableError(err)) throw err
      throw new EncryptionUnavailableError({ cause: err, retryAfterSeconds: encryptionRetryAfterSeconds() })
    }
  }

  /**
   * The current key (the one `getReadDeks(keyId)` lists first whenever the KMS has a current key),
   * without listing the other read keys; `null` when the KMS has no current key. Use it to
   * try the current key first and reach for `getReadDeks` only when a value does not open under it,
   * so a read that the current key serves never asks the KMS for the other keys. Cache-only while
   * the KMS is unhealthy; a throwing lookup surfaces as `EncryptionUnavailableError`. Under the
   * strict write resolver it is the first of `getReadDeks(keyId)`: the held current key, or with
   * none in hand the first listed read key, which may be the env-derived key (D71).
   */
  async getCurrentReadDek(keyId: string | null | undefined): Promise<TenantDek | null> {
    if (!keyId) return null
    if (!this.usesStrictWriteKeys()) return this.lookupCurrentDek(keyId)
    return (await this.getReadDeks(keyId))[0] ?? null
  }

  /**
   * The current read key under the strict write resolver: only a key the process holds (strict map,
   * KMS cache, the key held after the last listing), never a live strict lookup (D57). `null` means
   * no current key is in hand, and the read keys come from the listing alone (D71). A held key found
   * outside the strict map is recorded there, so a later request whose own KMS is new still writes
   * with it during an outage (QA F7, D55). Every source of `getHeldCurrentDek` is the Vault key: the
   * strict map, the Vault KMS cache, and the listing's `held`, which is that cache too; never the
   * env-derived key.
   */
  private lookupCurrentReadDek(keyId: string, recordHit = true): TenantDek | null {
    const held = this.getHeldCurrentDek(keyId)
    debug(held ? '✅ dek.read.held' : '🔎 dek.read.not-held', { tenantId: keyId })
    if (held) {
      if (recordHit) recordDekCacheMetric('service', 'hit')
      if (!this.holdsStrictWriteDek(keyId, held)) this.strictWriteDeks.set(keyId, { dek: held })
    }
    return held
  }

  private holdsStrictWriteDek(keyId: string, dek: TenantDek): boolean {
    const entry = this.readStrictWriteEntry(keyId)
    return Boolean(entry && 'dek' in entry && entry.dek.key === dek.key)
  }

  private async currentReadDek(keyId: string): Promise<TenantDek | null> {
    return this.usesStrictWriteKeys() ? this.lookupCurrentReadDek(keyId) : this.lookupCurrentDek(keyId)
  }

  private async getLegacyDek(tenantId: string | null | undefined): Promise<TenantDek | null> {
    if (!tenantId) return null
    const cached = this.dekCache.get(tenantId)
    if (cached && !this.isDekExpired(cached)) {
      recordDekCacheMetric('service', 'hit')
      return cached
    }
    if (cached) this.dekCache.delete(tenantId)
    recordDekCacheMetric('service', 'miss')
    const dek = await this.kms.getTenantDek(tenantId)
    if (!dek) {
      debug('🔎 dek.miss', { tenantId })
    } else {
      debug('✅ dek.hit', { tenantId })
    }
    if (dek) this.dekCache.set(tenantId, dek)
    return dek
  }

  /**
   * Provisions a DEK for a tenant that has none yet. Provisioning writes real key material to the
   * KMS/Vault backend, so it is a state change — not a cache fill; previews never reach it (#5950).
   * Concurrent first-time creation within this process is deduplicated so two callers can't each
   * generate a distinct DEK and overwrite one another (#2746).
   */
  private async provisionDek(tenantId: string): Promise<TenantDek | null> {
    if (this.usesStrictWriteKeys()) return this.lookupStrictWriteDek(tenantId, true)
    if (typeof this.kms.createTenantDek !== 'function') return null
    const pending = this.inflightDeks.get(tenantId)
    if (pending) return pending
    const creation = (async () => {
      const created = await this.kms.createTenantDek(tenantId)
      if (created) this.dekCache.set(tenantId, created)
      return created ?? null
    })()
    this.inflightDeks.set(tenantId, creation)
    try {
      return await creation
    } finally {
      this.inflightDeks.delete(tenantId)
    }
  }

  /**
   * @deprecated Provisioning moves to the write-key resolver; until then keep using it only after
   * `getWriteDek()` returned `null` on a write path. Kept with today's results; removal no earlier
   * than 0.14.0.
   * earliest-removal=0.14.0
   */
  async createDek(tenantId: string): Promise<TenantDek | null> {
    const dek = await this.kms.createTenantDek(tenantId)
    if (dek) this.dekCache.set(tenantId, dek)
    return dek
  }

  /**
   * Every key a decrypt may try for `keyId`, the current key first. The others come from
   * `KmsService.getTenantReadDeks` — with Vault and an env fallback key, the derived key that
   * sealed values written during a Vault outage. Values are always written with the current key.
   * While the KMS is unhealthy it answers from the key caches only and lists no other keys; a
   * throwing lookup or listing surfaces as `EncryptionUnavailableError`.
   */
  async getReadDeks(keyId: string | null | undefined): Promise<TenantDek[]> {
    if (!keyId) return []
    const current = await this.currentReadDek(keyId)
    const others = await this.getOtherReadDeks(keyId, current)
    if (current && vaultDekIsFresh(current)) return [current, ...others]
    const held = this.usesStrictWriteKeys() ? this.lookupCurrentReadDek(keyId, false) : null
    if (!held) return others
    return [held, ...others.filter((dek) => dek.key !== held.key)]
  }

  /**
   * Like {@link getReadDeks}, except under a strict primary key store (`vault` / `vault+env-fallback`)
   * a primary outage or failure throws `EncryptionUnavailableError` instead of silently returning
   * fallback-only keys. A healthy primary that legitimately has no key for `keyId` still returns
   * configured fallback keys.
   */
  async getStrictReadDeks(keyId: string | null | undefined): Promise<TenantDek[]> {
    if (!keyId) return []
    if (!this.usesStrictWriteKeys()) {
      if (typeof this.kms.getStrictTenantReadDeks === 'function') {
        let listed: TenantDek[]
        try {
          listed = await this.kms.getStrictTenantReadDeks(keyId)
        } catch (err) {
          if (isEncryptionUnavailableError(err)) throw err
          throw new EncryptionUnavailableError({
            retryAfterSeconds: encryptionRetryAfterSeconds(),
            cause: err,
          })
        }
        const current = await this.currentReadDek(keyId)
        if (!current) return listed
        return [current, ...listed.filter((dek) => dek.key !== current.key)]
      }
      return this.getReadDeks(keyId)
    }
    if (this.kms.isConfigured?.() === false) {
      throw new EncryptionUnavailableError({ retryAfterSeconds: encryptionRetryAfterSeconds() })
    }
    const primary = await this.lookupStrictWriteDek(keyId, false)
    const others = await this.getOtherReadDeks(keyId, primary, { recordUnhealthyMiss: false })
    if (primary && vaultDekIsFresh(primary)) return [primary, ...others.filter((dek) => dek.key !== primary.key)]
    return others
  }

  /**
   * Lists the other read keys once per tenant and current key, like `getDek`: a process-wide entry
   * that expires with the current key, shared by concurrent callers. A service built per
   * EntityManager gets its own KMS client, so listing per call made a live Vault read each time —
   * a full request timeout per read while Vault hangs. When the current key is derived,
   * the list can be empty because Vault is unavailable or has no key for the tenant.
   * The shorter expiry uses the configured Vault recovery interval so the next lookup
   * can pick up a Vault key once it becomes available.
   */
  private async getOtherReadDeks(
    keyId: string,
    current: TenantDek | null,
    options?: { recordUnhealthyMiss?: boolean },
  ): Promise<TenantDek[]> {
    const hasReadList = typeof this.kms.getTenantReadDeks === 'function'
    if (!hasReadList && !this.usesStrictWriteKeys()) return []
    if (!this.kms.isHealthy()) {
      if (current === null && this.usesStrictWriteKeys() && options?.recordUnhealthyMiss !== false) {
        recordDekCacheMetric('service', 'miss')
      }
      return []
    }
    const recordMetrics = hasReadList || current === null
    const currentKey = current?.key ?? null
    const listed = this.readDekLists.get(keyId)
    if (listed && Date.now() < listed.expiresAt) {
      if (listed.currentKey === currentKey) {
        if (recordMetrics) recordDekCacheMetric('service', 'hit')
        return listed.deks
      }
      if (listed.held && (currentKey === null || currentKey === listed.held.key)) {
        if (recordMetrics) recordDekCacheMetric('service', 'hit')
        return listed.deks.filter((dek) => dek.key !== listed.held?.key)
      }
    }
    const pending = this.inflightReadDekLists.get(keyId)
    if (pending && pending.currentKey === currentKey) {
      if (recordMetrics) recordDekCacheMetric('service', 'coalesced')
      return (await pending.deks)?.deks.filter(vaultDekIsFresh) ?? []
    }
    if (recordMetrics) recordDekCacheMetric('service', 'miss')
    const deks = this.listOtherReadDeks(keyId, current)
    this.inflightReadDekLists.set(keyId, { currentKey, deks })
    try {
      const listing = await deks
      const resolved = listing?.deks ?? null
      if (listing && resolved && this.inflightReadDekLists.get(keyId)?.deks === deks) {
        const held = current ? null : this.listingHeldDek(keyId)
        const anchor = current ?? held
        const currentKeyExpiresAt = resolved.reduce(
          (deadline, dek) => Math.min(deadline, vaultDekDeadline(dek)),
          Math.min((anchor?.fetchedAt ?? Date.now()) + DEK_CACHE_TTL_MS, vaultDekDeadline(anchor)),
        )
        const shortLived = resolved.length === 0 || (!current && !held)
        const unavailable = listing.unavailable && !current && !held
        this.readDekLists.set(keyId, {
          currentKey,
          deks: resolved,
          expiresAt: shortLived
            ? Math.min(currentKeyExpiresAt, Date.now() + resolveVaultRecoveryCooldownMs())
            : currentKeyExpiresAt,
          ...(held ? { held } : {}),
          ...(unavailable ? { unavailable: true as const } : {}),
        })
      }
      return resolved?.filter(vaultDekIsFresh) ?? []
    } finally {
      if (this.inflightReadDekLists.get(keyId)?.deks === deks) this.inflightReadDekLists.delete(keyId)
    }
  }

  /**
   * Under the strict write resolver, the key the KMS holds as current after a listing that started
   * with no current key in hand (a Vault key the listing fetched), so later reads in this process
   * count it as the current key until it expires. `null` keeps the list short-lived (D71).
   */
  private listingHeldDek(keyId: string): TenantDek | null {
    if (!this.usesStrictWriteKeys()) return null
    const held = this.kms.getCachedTenantDek?.(keyId) ?? null
    return isUsableDek(held) ? held : null
  }

  private remembersUnavailableListing(keyId: string): boolean {
    const listed = this.readDekLists.get(keyId)
    return Boolean(listed?.unavailable && Date.now() < listed.expiresAt)
  }

  /**
   * The other read keys. A strict-resolver KMS without a listing (Vault only) is asked with the
   * non-creating strict lookup (`resolveWriteDek` without `createIfMissing`), which honours the KMS
   * breaker and throws instead of answering `null` when Vault refuses or fails; that failure is the
   * listing's own outcome, `unavailable`, independent of other tenants' lookups on the same KMS.
   */
  private async listOtherReadDeks(keyId: string, current: TenantDek | null): Promise<ListedReadDeks | null> {
    if (typeof this.kms.getTenantReadDeks !== 'function' && this.usesStrictWriteKeys()) {
      return this.lookupStrictReadDek(keyId, current)
    }
    try {
      const listed = typeof this.kms.getTenantReadDeks === 'function'
        ? await this.kms.getTenantReadDeks(keyId) ?? []
        : await resolveReadDeks(this.kms, keyId)
      return { deks: listed.filter((dek) => dek.key !== current?.key), unavailable: false }
    } catch (err) {
      if (this.strictProvider || isEncryptionUnavailableError(err)) throw err
      logger.warn('Could not list the other read keys for a tenant', {
        tenantId: keyId,
        message: (err as Error)?.message ?? String(err),
      })
      reportTelemetryError(err, {
        module: 'encryption',
        code: 'encryption.read_keys_lookup_failed',
        attributes: { tenantId: keyId },
      })
      throw new EncryptionUnavailableError({ cause: err, retryAfterSeconds: encryptionRetryAfterSeconds() })
    }
  }

  private async lookupStrictReadDek(keyId: string, current: TenantDek | null): Promise<ListedReadDeks> {
    try {
      const dek = await resolveWriteDek(this.kms, keyId, { createIfMissing: false })
      return { deks: dek && dek.key !== current?.key ? [dek] : [], unavailable: false }
    } catch (err) {
      if (this.strictProvider) throw err
      debug('⛔️ dek.read.lookup-failed', { tenantId: keyId })
      return { deks: [], unavailable: true }
    }
  }

  /**
   * Resolves `key` from its scope's map rows (`loadScopeRows`), which one read shares across every
   * entity of the scope, or from its own statement when the scope is too large to read whole.
   */
  private async loadPolicy(
    key: MapCacheKey,
    em: EntityManager,
    memoOptions: MemoizedEncryptionReadOptions,
    trx?: KyselyPolicyExecutor,
  ): Promise<ResolvedEncryptionPolicy> {
    const scopeRows = await this.loadScopeRows(key, em, memoOptions, trx)
    if (scopeRows) return this.resolvePolicyRecords(key, rowsOfEntity(scopeRows, key.entityId))
    return this.loadEntityPolicy(key, em, trx)
  }

  /**
   * Every live map row that can decide a policy in one scope, for all entities at once: the
   * filter of `loadEntityPolicy` without the entity. A request then resolves each entity's policy
   * from its scope's rows in memory instead of running one statement per entity and scope. The
   * rows share the policies' memo, so map writes and invalidation drop them the same way.
   * `null` when the scope holds more than `SCOPE_ROWS_LIMIT` rows.
   */
  private loadScopeRows(
    scope: MapScope,
    em: EntityManager,
    memoOptions: MemoizedEncryptionReadOptions,
    trx?: KyselyPolicyExecutor,
  ): Promise<EncryptionMapRows | null> {
    return resolveMemoizedEncryptionScopeRows(
      scopeCacheKey(scope),
      em,
      () => this.readScopeRows(scope, em, trx),
      memoOptions,
    )
  }

  private async readScopeRows(
    scope: MapScope,
    em: EntityManager,
    trx?: KyselyPolicyExecutor,
  ): Promise<EncryptionMapRows | null> {
    if (trx) {
      const rows = await queryEncryptionMapsWithKysely(trx, {
        tenantId: scope.tenantId ?? null,
        organizationId: scope.organizationId ?? null,
        limit: SCOPE_ROWS_LIMIT + 1,
      })
      return rows.length > SCOPE_ROWS_LIMIT ? null : rows
    }
    const conn = getSqlExecutor(em)
    if (!conn) {
      throw new Error('[internal] Encryption policy lookup requires an EntityManager that can execute SQL')
    }
    const filter = readMapScopeFilter(scope)
    const rows = toMapRows(await conn.execute(`
      select entity_id, tenant_id, organization_id, fields_json
      from encryption_maps
      where is_active = true
        and deleted_at is null
        and ${filter.clause}
      order by organization_id asc, created_at asc, id asc
      limit ${SCOPE_ROWS_LIMIT + 1}
    `, filter.parameters))
    return rows.length > SCOPE_ROWS_LIMIT ? null : rows
  }

  /**
   * Reads every row that can decide the policy for `key` in ONE statement: the exact scope, the
   * tenant-wide scope, and the global scope — plus, at the tenant-wide scope, every
   * organization-scoped map of the tenant for the all-organizations aggregate (#5949). Precedence
   * and duplicate merging happen in JS so the result is identical to resolving the fallback chain
   * one scope at a time.
   */
  private async loadEntityPolicy(
    key: MapCacheKey,
    em?: EntityManager,
    trx?: KyselyPolicyExecutor,
  ): Promise<ResolvedEncryptionPolicy> {
    if (trx) {
      const records = await queryEncryptionMapsWithKysely(trx, {
        entityId: key.entityId,
        tenantId: key.tenantId,
        organizationId: key.organizationId,
      })
      return this.resolvePolicyRecords(key, records)
    }
    // Bypass ORM lifecycle hooks to avoid recursive decrypt loops by querying directly.
    const conn = getSqlExecutor(em ?? this.em)
    if (!conn) {
      throw new Error('[internal] Encryption policy lookup requires an EntityManager that can execute SQL')
    }
    const filter = readMapScopeFilter({ tenantId: key.tenantId, organizationId: key.organizationId })
    const sqlQuery = `
      select entity_id, tenant_id, organization_id, fields_json
      from encryption_maps
      where entity_id = ?
        and is_active = true
        and deleted_at is null
        and ${filter.clause}
      order by organization_id asc, created_at asc, id asc
    `
    const params = [key.entityId, ...filter.parameters]
    const rows = await conn.execute(sqlQuery, params)
    const records = Array.isArray(rows)
      ? rows.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object')
      : []

    return this.resolvePolicyRecords(key, records)
  }

  private resolvePolicyRecords(key: MapCacheKey, records: Record<string, unknown>[]): ResolvedEncryptionPolicy {
    const includeAllOrganizations = key.organizationId == null
    const map = this.pickMostSpecificMap(key, records)
    const mapRules = normalizeEncryptedFieldRules(map?.fields)
    if (!includeAllOrganizations) return { map, fields: mapRules }
    const organizationRows = records.filter((record) => (
      sameScopeId(readScopeId(record, 'tenant_id', 'tenantId'), key.tenantId)
      && readScopeId(record, 'organization_id', 'organizationId') !== null
    ))
    const organizationRules = mergeEncryptedFieldRules(
      organizationRows.map((record) => normalizeEncryptedFieldRules(readEncryptedFieldsJson(record))),
    )
    return { map, fields: mapRules, organizationFields: organizationRules }
  }

  private pickMostSpecificMap(key: MapCacheKey, records: Record<string, unknown>[]): EncryptionMapRecord | null {
    const candidates: MapCacheKey[] = [
      key,
      { entityId: key.entityId, tenantId: key.tenantId, organizationId: null },
      { entityId: key.entityId, tenantId: null, organizationId: null },
    ]
    for (const candidate of candidates) {
      const matches = records.filter((record) => (
        sameScopeId(readScopeId(record, 'tenant_id', 'tenantId'), candidate.tenantId)
        && sameScopeId(readScopeId(record, 'organization_id', 'organizationId'), candidate.organizationId)
      ))
      if (!matches.length) {
        debug('🔍 encmap.miss', {
          entityId: candidate.entityId,
          tenantId: candidate.tenantId,
          organizationId: candidate.organizationId,
        })
        continue
      }
      if (matches.length > 1) {
        logger.warn('Duplicate live encryption maps detected; merging field rules fail-safe', {
          entityId: candidate.entityId,
          tenantId: candidate.tenantId,
          organizationId: candidate.organizationId,
          count: matches.length,
        })
      }
      return {
        entityId: String(matches[0].entity_id ?? matches[0].entityId ?? key.entityId),
        fields: mergeEncryptedFieldRules(matches.map((record) => normalizeEncryptedFieldRules(readEncryptedFieldsJson(record)))),
      }
    }
    return null
  }

  private applySystemDefault(record: EncryptionMapRecord | null, entityId: string): EncryptionMapRecord | null {
    const declared = this.systemDefaultMaps.get(entityId)
    if (!declared) return record
    const fields: EncryptedFieldRule[] = declared.fields.map((field) => ({
      field: field.field,
      hashField: field.hashField ?? null,
    }))
    const declaredFields = new Set(fields.map((field) => field.field))
    for (const field of record?.fields ?? []) {
      if (!declaredFields.has(field.field)) fields.push(field)
    }
    return {
      entityId,
      keyScope: 'system',
      fields,
    }
  }

  /**
   * Resolve policy from the canonical table. Nothing is retained across units of work: no
   * invalidation protocol can make process-local state authoritative after an independent worker
   * commits a map mutation.
   *
   * Within one unit of work repeated decisions for the same scope share a single read, so loading N
   * rows or running the before/after hooks of one flush costs one query instead of one per row and
   * hook. The unit of work is the caller's open transaction when there is one, otherwise the owned
   * request scope (bounded by `OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS`), otherwise the caller's
   * EntityManager. Each flush retires the unit-of-work memo. Map writes also retire the request
   * memo, and process-wide invalidation retires all policy memos. Outside a request, calls that do not hand in an EntityManager fall back to the
   * long-lived service EntityManager and are never memoized. See `resolveMemoizedEncryptionPolicy`.
   */
  private resolvePolicy(
    key: MapCacheKey,
    em?: EntityManager,
    trx?: KyselyPolicyExecutor,
  ): Promise<ResolvedEncryptionPolicy> {
    const lookupEm = em ?? this.em
    const memoOptions: MemoizedEncryptionReadOptions = {
      memoizeNonTransactionalEntityManager: em !== undefined,
      requestScopeKey: scopeCacheKey(key),
      ...(trx ? { trx } : {}),
    }
    return resolveMemoizedEncryptionPolicy(
      cacheKey(key),
      lookupEm,
      (requestScoped) => requestScoped
        ? this.loadPolicy(key, lookupEm, memoOptions, trx)
        : this.loadEntityPolicy(key, lookupEm, trx),
      memoOptions,
    ).then((policy) => this.applyPolicyDefaults(key.entityId, policy))
  }

  private applyPolicyDefaults(entityId: string, policy: ResolvedEncryptionPolicy): ResolvedEncryptionPolicy {
    const map = this.applySystemDefault(policy.map, entityId)
    const mapFields = map === policy.map ? policy.fields : normalizeEncryptedFieldRules(map?.fields)
    const fields = policy.organizationFields
      ? mergeEncryptedFieldRules([mapFields, policy.organizationFields])
      : mapFields
    return { map, fields }
  }

  /**
   * Drops the policy reads memoized by every EntityManager of this process. Map writers call it
   * after their write commits; readers in other processes never depended on it, because policy is
   * not cached across units of work.
   */
  async invalidateMap(entityId: string, tenantId: string | null, organizationId: string | null): Promise<void> {
    debug('♻️ encmap.invalidate', { entityId, tenantId, organizationId })
    invalidateEncryptionPolicyMemos()
  }

  // Force a flush of a tenant's cached DEK across the service-level cache and the
  // underlying KMS cache so an operator can pick up a rotated/revoked key without
  // a process restart (#2746).
  invalidateDek(tenantId: string): void {
    this.dekCache.delete(tenantId)
    this.inflightDeks.delete(tenantId)
    this.readDekLists.delete(tenantId)
    this.inflightReadDekLists.delete(tenantId)
    this.strictWriteDeks.delete(tenantId)
    this.inflightStrictWriteDeks.delete(`lookup:${tenantId}`)
    this.inflightStrictWriteDeks.delete(`create:${tenantId}`)
    this.kms.invalidateDek?.(tenantId)
    notifyDekInvalidated(tenantId)
  }

  /**
   * Lists the fields an encryption map marks as encrypted at rest.
   *
   * `isEnabled()` folds the environment toggle together with KMS health, so by default an
   * unhealthy KMS reports "nothing is encrypted" — which is safe for write paths but wrong for
   * readers that must decide whether a stored column holds ciphertext. `ignoreRuntimeHealth`
   * answers the on-disk question instead: it consults the map even when the KMS cannot currently
   * resolve a DEK, so callers can fail closed rather than treat ciphertext as plaintext (#4622).
   */
  async getEncryptedFieldNames(
    entityId: string,
    tenantId: string | null | undefined,
    organizationId?: string | null,
    options?: { ignoreRuntimeHealth?: boolean; em?: EntityManager; trx?: KyselyPolicyExecutor }
  ): Promise<string[]> {
    if (options?.ignoreRuntimeHealth) {
      if (!isTenantDataEncryptionEnabled()) return []
    } else if (!this.isEnabled()) {
      return []
    }
    const { fields } = await this.resolvePolicy(
      { entityId, tenantId: tenantId ?? null, organizationId: organizationId ?? null },
      options?.em,
      options?.trx,
    )
    return fields.map((rule) => rule.field)
  }

  /** @internal */
  async getEncryptedFieldNamesBatch(
    entityIds: readonly string[],
    tenantId: string | null | undefined,
    organizationId?: string | null,
    options?: { ignoreRuntimeHealth?: boolean; em?: EntityManager; trx?: KyselyPolicyExecutor },
  ): Promise<ReadonlyMap<string, readonly string[]>> {
    if (options?.ignoreRuntimeHealth ? !isTenantDataEncryptionEnabled() : !this.isEnabled()) return new Map()
    const lookupEm = options?.em ?? this.em
    const trx = options?.trx
    if (!trx && lookupEm.isInTransaction?.()) return new Map()
    const distinctIds = [...new Set(entityIds)]
    if (!distinctIds.length) return new Map()
    const connection = trx ? null : getSqlExecutor(lookupEm)
    if (!trx && !connection) throw new Error('[internal] Encryption policy lookup requires an EntityManager that can execute SQL')
    const scope: MapScope = { tenantId: tenantId ?? null, organizationId: organizationId ?? null }
    const memoOptions: MemoizedEncryptionReadOptions = {
      requestScopeKey: scopeCacheKey(scope),
      memoizeNonTransactionalEntityManager: options?.em !== undefined,
      cacheOnlyOnSuccess: true,
      ...(trx ? { trx } : {}),
    }
    let scopeRows: Promise<EncryptionMapRows | null> | undefined
    const load = (key: MapCacheKey): Promise<ResolvedEncryptionPolicy> => {
      scopeRows ??= this.loadScopeRows(scope, lookupEm, memoOptions, trx)
      return scopeRows.then((rows) => rows
        ? this.resolvePolicyRecords(key, rowsOfEntity(rows, key.entityId))
        : loadBatched(key))
    }
    const missingIds = new Set<string>()
    let pendingRows: Promise<Record<string, unknown>[]> | undefined
    const loadBatched = (key: MapCacheKey): Promise<ResolvedEncryptionPolicy> => {
      missingIds.add(key.entityId)
      pendingRows ??= Promise.resolve().then(async () => {
        const candidates = [...missingIds]
        if (trx) {
          return queryEncryptionMapsWithKysely(trx, {
            entityIds: candidates,
            tenantId: tenantId ?? null,
            organizationId: organizationId ?? null,
          })
        }
        const filter = readMapScopeFilter({
          tenantId: tenantId ?? null,
          organizationId: organizationId ?? null,
        })
        const placeholders = candidates.map(() => '?').join(', ')
        const parameters = [...candidates, ...filter.parameters]
        const rows = await connection!.execute(`
          select entity_id, tenant_id, organization_id, fields_json
          from encryption_maps
          where entity_id in (${placeholders})
            and is_active = true
            and deleted_at is null
            and ${filter.clause}
          order by organization_id asc, created_at asc, id asc
        `, parameters)
        return Array.isArray(rows)
          ? rows.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object')
          : []
      })
      return pendingRows.then((records) => this.resolvePolicyRecords(
        key,
        records.filter((record) => (record.entity_id ?? record.entityId) === key.entityId),
      ))
    }
    return new Map(await Promise.all(distinctIds.map(async (entityId) => {
      const key = { entityId, tenantId: tenantId ?? null, organizationId: organizationId ?? null }
      const rawPolicy = await resolveMemoizedEncryptionPolicy(cacheKey(key), lookupEm, (requestScoped) => requestScoped ? load(key) : loadBatched(key), memoOptions)
      const policy = this.applyPolicyDefaults(entityId, rawPolicy)
      return [entityId, policy.fields.map((rule) => rule.field)] as const
    })))
  }

  async describeFieldPolicy(
    entityId: string,
    tenantId: string,
    organizationId: string | null,
    em?: EntityManager,
    trx?: KyselyPolicyExecutor,
  ): Promise<Array<{ field: string; hashField?: string }>> {
    const { fields } = await this.resolvePolicy({ entityId, tenantId, organizationId }, em, trx)
    return fields.map(({ field, hashField }) => hashField ? { field, hashField } : { field })
  }

  async getLookupHashRules(
    entityId: string,
    tenantId: string | null,
    organizationId: string | null,
    options?: { em?: EntityManager; trx?: KyselyPolicyExecutor },
  ): Promise<Array<{ field: string; hashField: string }>> {
    const { fields } = await this.resolvePolicy({ entityId, tenantId, organizationId }, options?.em, options?.trx)
    return fields.flatMap(({ field, hashField }) => hashField ? [{ field, hashField }] : [])
  }

  private encryptFields(
    obj: Record<string, unknown>,
    fields: EncryptedFieldRule[],
    dek: TenantDek,
    keyedHashFields?: ReadonlySet<string>,
    context?: {
      entityId?: string | null
      keyId?: string | null
      recordId?: string | null
      rejectPreEncrypted?: boolean
      recordProcessSeal?: boolean
    },
  ): Record<string, unknown> {
    const clone: Record<string, unknown> = { ...obj }
    const recordId = extractRecordId(clone, context?.recordId)
    const aadScope = context ? { entityId: context.entityId, keyId: context.keyId, recordId } : undefined
    for (const rule of fields) {
      const key = findKey(clone, rule.field)
      if (!key) continue
      const value = clone[key]
      const hashField = rule.hashField
      const keyedOnly = !!hashField && keyedHashFields?.has(toSnakeCase(hashField))
      if (value === null && hashField && keyedOnly) clone[findKey(clone, hashField) ?? hashField] = null
      if (value === null || value === undefined) continue
      const exactAad = buildFieldAadContext(aadScope, rule.field, true)
      if (context?.rejectPreEncrypted && typeof value === 'string' && isEncryptedPayloadShape(value)) {
        const receipt = consumeProcessSealReceipt(value, {
          entityId: context.entityId,
          field: rule.field,
          keyId: context.keyId,
          recordId,
        })
        if (receipt) {
          if (receipt.recordId === null && recordId !== null && exactAad) {
            const unboundAad = buildFieldAadContext(aadScope, rule.field, false)
            const reopened = unboundAad ? decryptWithAesGcm(value, dek.key, { aad: unboundAad }) : null
            if (reopened !== null) {
              clone[key] = encryptWithAesGcm(reopened, dek.key, { version: 'v2', aad: exactAad }).value
              continue
            }
          } else if (isEncryptedWithDek(value, dek, exactAad)) {
            continue
          }
        }
      }
      // Avoid double-encrypting payloads that genuinely decrypt under this DEK and,
      // for v2 envelopes, match the exact (tenant, entity, field, recordId) AAD.
      // Newly created records reject any pre-encrypted envelope (v1 or v2) unless it carries
      // a single-use in-process seal receipt for this exact entity/field/key/record scope.
      if (!context?.rejectPreEncrypted && isEncryptedWithDek(value, dek, exactAad)) continue
      // Failing that check does not prove the value is plaintext. A well-formed
      // envelope sealed under a *different* key — or a v2 envelope bound to a different
      // entity/field/record, or a legacy v1 envelope passed into a rejectPreEncrypted write —
      // lands here and fails closed instead of silently re-wrapping or replaying it (#5951, #14953).
      assertNotSealedUnderAnotherKey(value, rule.field)
      const serialized = typeof value === 'string' ? value : JSON.stringify(value)
      const payload = exactAad
        ? encryptWithAesGcm(serialized, dek.key, { version: 'v2', aad: exactAad })
        : encryptWithAesGcm(serialized, dek.key)
      clone[key] = payload.value
      if (context?.recordProcessSeal && context.entityId && context.keyId && typeof payload.value === 'string') {
        recordProcessSealReceipt(payload.value, {
          entityId: context.entityId,
          field: rule.field,
          keyId: context.keyId,
          recordId,
        })
      }
      if (hashField) {
        const hash = hashForLookup(serialized)
        const missingPepper = keyedOnly && !hash.startsWith('v2:')
        if (missingPepper && !warnedMissingLookupPepper) {
          warnedMissingLookupPepper = true
          logger.warn('Keyed lookup hash unavailable. Configure LOOKUP_HASH_PEPPER.')
        }
        clone[findKey(clone, hashField) ?? hashField] = missingPepper ? null : hash
      }
    }
    return clone
  }

  private decryptFields(
    obj: Record<string, unknown>,
    fields: EncryptedFieldRule[],
    deks: readonly TenantDek[],
    context?: { entityId?: string | null; keyId?: string | null; recordId?: string | null },
  ): Record<string, unknown> {
    const clone: Record<string, unknown> = { ...obj }
    const recordId = extractRecordId(clone, context?.recordId)
    const aadScope = context ? { entityId: context.entityId, keyId: context.keyId, recordId } : undefined
    const decryptEnvelopeWithDek = (
      payload: string,
      dek: TenantDek,
      exactAad: AesGcmAadContext | null,
      fieldOnlyAad: AesGcmAadContext | null,
    ): string | null => {
      const parsed = parseEncryptedPayload(payload)
      if (!parsed) return null
      if (parsed.version === 'v2') {
        if (!exactAad) return null
        const opened = decryptWithAesGcm(payload, dek.key, { aad: exactAad })
        if (opened !== null) return opened
        // Allow reading a v2 value sealed before a record ID was assigned (AAD recordId=null).
        // A value sealed WITH a different recordId still fails GCM authentication.
        if (fieldOnlyAad && recordId !== null) {
          return decryptWithAesGcm(payload, dek.key, { aad: fieldOnlyAad })
        }
        return null
      }
      return decryptWithAesGcm(payload, dek.key)
    }
    const decryptWithDek = (
      payload: string,
      dek: TenantDek,
      exactAad: AesGcmAadContext | null,
      fieldOnlyAad: AesGcmAadContext | null,
    ): string | null => {
      const outer = parseEncryptedPayload(payload)
      if (!outer) return null
      const first = decryptEnvelopeWithDek(payload, dek, exactAad, fieldOnlyAad)
      if (first === null) return null
      // Handle accidental double-encryption only within the same envelope version and
      // never via a weaker recordId:null fallback inside an outer v2 envelope (#14953).
      const inner = parseEncryptedPayload(first)
      if (inner && inner.version === outer.version) {
        const second = inner.version === 'v2'
          ? (exactAad ? decryptWithAesGcm(first, dek.key, { aad: exactAad }) : null)
          : decryptWithAesGcm(first, dek.key)
        return second ?? first
      }
      return first
    }
    const maybeDecrypt = (
      payload: string,
      exactAad: AesGcmAadContext | null,
      fieldOnlyAad: AesGcmAadContext | null,
    ): string | null => {
      for (const dek of deks) {
        const decrypted = decryptWithDek(payload, dek, exactAad, fieldOnlyAad)
        if (decrypted !== null) return decrypted
      }
      return null
    }
    for (const rule of fields) {
      const key = findKey(clone, rule.field)
      if (!key) continue
      const value = clone[key]
      if (typeof value !== 'string') continue
      const exactAad = buildFieldAadContext(aadScope, rule.field, true)
      const fieldOnlyAad = recordId !== null ? buildFieldAadContext(aadScope, rule.field, false) : null
      const decrypted = maybeDecrypt(value, exactAad, fieldOnlyAad)
      if (decrypted === null) continue
      // Entity fields are typed columns (string/text). Never auto-parse to an object —
      // it triggers React-render crashes when a string value happens to be valid JSON
      // (issue #1810 follow-up). Custom field values use a separate helper that
      // preserves their typed-JSON contract.
      clone[key] = decrypted
    }
    return clone
  }

  /**
   * Encrypts the fields an entity's encryption map covers, with the key `requireWriteDek` returns:
   * without a usable key it rejects under `reject` and stores the payload as is under `plaintext`.
   *
   * `options.createMissingDek` (default `true`) controls whether a tenant without
   * a DEK gets one provisioned as a side effect. Preview/check callers — most
   * notably `mercato entities rotate-encryption-key --dry-run` — pass `false` so a
   * read-only invocation cannot write key material to KMS (issue #5950). With
   * `false` and no existing DEK the payload is returned unchanged and nothing throws.
   */
  async encryptEntityPayload(
    entityId: string,
    payload: Record<string, unknown>,
    tenantId: string | null | undefined,
    organizationId?: string | null,
    options?: {
      createMissingDek?: boolean
      em?: EntityManager
      trx?: KyselyPolicyExecutor
      recordId?: string | null
      rejectPreEncrypted?: boolean
    }
  ): Promise<Record<string, unknown>> {
    if (!isTenantDataEncryptionEnabled()) {
      debug('⚪️ encrypt.skip.disabled', { entityId, tenantId })
      return payload
    }
    const { map, fields } = await this.resolvePolicy(
      { entityId, tenantId: tenantId ?? null, organizationId: organizationId ?? null },
      options?.em,
      options?.trx,
    )
    if (!fields.length) {
      debug('⚪️ encrypt.skip.no-map', { entityId, tenantId })
      return payload
    }
    const keyId = resolveEncryptionKeyId(entityId, map?.keyScope, tenantId)
    const dek = await this.requireWriteDek(keyId, { createIfMissing: options?.createMissingDek !== false })
    if (!dek) {
      debug('⚠️ encrypt.skip.no-dek', { entityId, tenantId, keyScope: map?.keyScope ?? 'tenant' })
      return payload
    }
    return this.sealFields(entityId, payload, fields, dek, keyId, {
      recordId: options?.recordId,
      rejectPreEncrypted: options?.rejectPreEncrypted,
    })
  }

  /**
   * The write decision for one row (D15): the map's encrypted fields (regardless of runtime KMS
   * health), the row's key id (a `system:` key for a system-scoped map) and the key the write may
   * seal under. It probes with `requireWriteDek(keyId, { createIfMissing: false })`, which never
   * provisions and makes no KMS call while unhealthy, and calls `requireWriteDek(keyId)` only when
   * the change set holds a non-null encrypted field (the whole payload when no change set is given),
   * so under `reject` such a write throws and under `plaintext` it gets `writeDek: null`.
   * Encrypted fields are matched under their property and column names.
   */
  async resolveWriteDecision(
    entityId: string,
    payload: Record<string, unknown>,
    scope: { tenantId?: string | null; organizationId?: string | null },
    options?: { changeSet?: { payload?: Record<string, unknown> | null } | null; em?: EntityManager; trx?: KyselyPolicyExecutor },
  ): Promise<WriteDecision> {
    if (!isTenantDataEncryptionEnabled()) return { fields: [], keyId: null, writeDek: null }
    const { map, fields } = await this.resolvePolicy(
      { entityId, tenantId: scope.tenantId ?? null, organizationId: scope.organizationId ?? null },
      options?.em,
      options?.trx,
    )
    const names = fields.map((rule) => rule.field)
    if (!fields.length) return { fields: names, keyId: null, writeDek: null }
    const keyId = resolveEncryptionKeyId(entityId, map?.keyScope, scope.tenantId)
    const probe = await this.requireWriteDek(keyId, { createIfMissing: false })
    if (probe) return { fields: names, keyId, writeDek: probe }
    const changes = options?.changeSet?.payload ?? payload
    const demandsKey = fields.some((rule) => {
      const key = findKey(changes, rule.field)
      return key !== null && carriesContent(changes[key])
    })
    if (!demandsKey) return { fields: names, keyId, writeDek: null }
    return { fields: names, keyId, writeDek: await this.requireWriteDek(keyId) }
  }

  /**
   * @internal Seals `payload` with the key of a decision `resolveWriteDecision` returned for the same
   * row; returns the payload unchanged when the decision carries no key.
   */
  async sealWithWriteDecision(
    entityId: string,
    payload: Record<string, unknown>,
    scope: { tenantId?: string | null; organizationId?: string | null },
    decision: WriteDecision,
    options?: {
      em?: EntityManager
      trx?: KyselyPolicyExecutor
      recordId?: string | null
      rejectPreEncrypted?: boolean
    },
  ): Promise<Record<string, unknown>> {
    if (!decision.writeDek || !isTenantDataEncryptionEnabled()) return payload
    const { fields } = await this.resolvePolicy(
      { entityId, tenantId: scope.tenantId ?? null, organizationId: scope.organizationId ?? null },
      options?.em,
      options?.trx,
    )
    if (!fields.length) return payload
    return this.sealFields(entityId, payload, fields, decision.writeDek, decision.keyId, {
      recordId: options?.recordId,
      rejectPreEncrypted: options?.rejectPreEncrypted,
      recordProcessSeal: false,
    })
  }

  private async sealFields(
    entityId: string,
    payload: Record<string, unknown>,
    fields: EncryptedFieldRule[],
    dek: TenantDek,
    keyId: string | null,
    options?: { recordId?: string | null; rejectPreEncrypted?: boolean; recordProcessSeal?: boolean },
  ): Promise<Record<string, unknown>> {
    debug('🔒 encrypt_entity', { entityId, fields: fields.length })
    const recordId = extractRecordId(payload, options?.recordId)
    const context = { entityId, keyId, recordId }
    const reopened = options?.rejectPreEncrypted
      ? payload
      : await this.reopenSealedUnderOtherReadKeys(payload, fields, dek, keyId, context)
    return this.encryptFields(reopened, fields, dek, this.keyedHashFields.get(entityId), {
      ...context,
      rejectPreEncrypted: options?.rejectPreEncrypted,
      recordProcessSeal: options?.recordProcessSeal ?? true,
    })
  }

  /**
   * Opens fields still sealed under one of the tenant's other read keys (the derived key that sealed
   * values during a Vault outage) so the write re-seals them under the current key. Raw rows reach
   * the encrypt path untouched by a decrypt, e.g. index rebuilds. A value no read key opens stays as
   * stored, and the encrypt path still refuses it with `WRONG_KEY`.
   */
  private async reopenSealedUnderOtherReadKeys(
    payload: Record<string, unknown>,
    fields: EncryptedFieldRule[],
    dek: TenantDek,
    keyId: string | null,
    context?: { entityId?: string | null; keyId?: string | null; recordId?: string | null },
  ): Promise<Record<string, unknown>> {
    const sealedElsewhere = fields.filter((rule) =>
      isSealedUnderAnotherKey(payload, rule.field, dek, buildFieldAadContext(context, rule.field, true)),
    )
    if (!sealedElsewhere.length || !keyId) return payload
    const otherDeks = await this.getOtherReadDeks(keyId, dek)
    if (!otherDeks.length) return payload
    debug('🔒 encrypt_entity.reseal_other_keys', { fields: sealedElsewhere.length })
    return this.decryptFields(payload, sealedElsewhere, otherDeks, context)
  }

  private createDecryptTimer(metricsActive: boolean = isEncryptionMetricsActive()): DecryptTimer {
    let shouldTime: boolean | undefined
    let durationMs = 0
    let timed = false
    return {
      run: (target, rules, deks, context) => {
        if (!metricsActive) return this.decryptFields(target, rules, deks, context)
        if (shouldTime === undefined) shouldTime = shouldSampleDecryptDuration()
        if (!shouldTime) return this.decryptFields(target, rules, deks, context)
        const startedAt = performance.now()
        try {
          return this.decryptFields(target, rules, deks, context)
        } finally {
          durationMs += Math.max(0, performance.now() - startedAt)
          timed = true
        }
      },
      record: () => {
        if (metricsActive && timed) recordDecryptDurationMetric(durationMs / 1_000)
      },
      discard: () => {
        durationMs = 0
        timed = false
      },
    }
  }

  private async prepareEntityDecrypt(
    entityId: string,
    tenantId: string | null | undefined,
    organizationId: string | null | undefined,
    options?: { em?: EntityManager; trx?: KyselyPolicyExecutor },
  ): Promise<EntityDecryptPlan> {
    if (!isTenantDataEncryptionEnabled()) {
      debug('⚪️ decrypt.skip.disabled', { entityId, tenantId })
      return { kind: 'skip' }
    }
    const { map, fields } = await this.resolvePolicy(
      { entityId, tenantId: tenantId ?? null, organizationId: organizationId ?? null },
      options?.em,
      options?.trx,
    )
    if (!fields.length) {
      debug('⚪️ decrypt.skip.no-map', { entityId, tenantId })
      return { kind: 'skip' }
    }
    const scope: DecryptPlanScope = { entityId, tenantId, fields }
    const keyId = resolveEncryptionKeyId(entityId, map?.keyScope, tenantId)
    let dek: TenantDek | null
    try {
      dek = keyId ? await this.currentReadDek(keyId) : null
    } catch (err) {
      if (isUnavailableKeyLookupKept(err)) return { ...scope, kind: 'kept', keyId }
      throw err
    }
    if (!dek && keyId && this.usesStrictWriteKeys()) {
      let readDeks: TenantDek[]
      try {
        readDeks = await this.getReadDeks(keyId)
      } catch (err) {
        if (isUnavailableKeyLookupKept(err)) return { ...scope, kind: 'kept', keyId }
        throw err
      }
      if (readDeks.length) {
        debug('🔓 decrypt_entity.read_keys', { entityId, tenantId, fields: fields.length })
        return { ...scope, kind: 'read-keys', keyId, deks: readDeks }
      }
    }
    if (!dek || !keyId) {
      debug('⚠️ decrypt.skip.no-dek', { entityId, tenantId, keyScope: map?.keyScope ?? 'tenant' })
      return { ...scope, kind: 'no-dek', keyId }
    }
    if (isEncryptionDebugEnabled()) {
      debug('🔓 decrypt_entity', { entityId, tenantId, organizationId, fields: fields.length })
    }
    return { ...scope, kind: 'current', keyId, dek }
  }

  /**
   * Opens one row with the keys in `plan`. A caller that reuses a plan for many rows passes
   * `reopen`, which reads the row with freshly resolved keys. It answers a sealed row whenever the
   * plan has no current key that could open it or a held key expired, so a plan that went stale
   * mid-scan gives the same plaintext, error or kept value as a fresh read.
   */
  private openEntityRow(
    plan: ActiveDecryptPlan,
    payload: Record<string, unknown>,
    timer: DecryptTimer,
    status?: DecryptStatus,
    reopen?: () => Promise<Record<string, unknown>>,
    recordId?: string | null,
  ): TenantFieldDecryptResult {
    const aadContext = { entityId: plan.entityId, keyId: plan.keyId, recordId }
    const finish = (result: Record<string, unknown>) => {
      const sealed = plan.fields.some((rule) => isUnopenedEnvelope(result, payload, rule.field))
      if (status) status.readKeyAvailable = !sealed && status.readKeyAvailable !== false
      if (sealed) this.assertSealedReadAllowed(plan.keyId)
      return result
    }
    const keepStored = () => {
      if (status) status.readKeyAvailable = false
      return payload
    }
    const heldDeks = plan.kind === 'current' ? [plan.dek] : plan.kind === 'read-keys' ? plan.deks : []
    if (reopen) {
      const unusable = heldDeks.length
        ? heldDeks.some((dek) => this.isDekExpired(dek))
        : plan.fields.some((rule) => isSealedField(payload, rule.field))
      if (unusable) return { payload, needsSlowPath: true, finish: reopen }
    }
    if (plan.kind === 'kept') return { payload: keepStored(), needsSlowPath: false }
    if (plan.kind === 'read-keys') {
      const opened = timer.run(payload, plan.fields, plan.deks, aadContext)
      if (reopen && plan.fields.some((rule) => isUnopenedEnvelope(opened, payload, rule.field))) {
        return { payload, needsSlowPath: true, finish: reopen }
      }
      return { payload: finish(opened), needsSlowPath: false }
    }
    if (plan.kind === 'no-dek') {
      keepStored()
      if (plan.fields.some((rule) => isSealedField(payload, rule.field))) this.assertSealedReadAllowed(plan.keyId)
      return { payload, needsSlowPath: false }
    }
    const decrypted = timer.run(payload, plan.fields, [plan.dek], aadContext)
    const unopened = plan.fields.filter((rule) => isUnopenedEnvelope(decrypted, payload, rule.field))
    if (!unopened.length) {
      if (status) status.readKeyAvailable = status.readKeyAvailable !== false
      return { payload: decrypted, needsSlowPath: false }
    }
    return {
      payload,
      needsSlowPath: true,
      finish: async () => {
        let activeDek = plan.dek
        let currentResult = decrypted
        let remaining = unopened
        if (reopen) {
          let freshDek: TenantDek | null
          try {
            freshDek = await this.currentReadDek(plan.keyId)
          } catch (err) {
            if (isUnavailableKeyLookupKept(err)) return keepStored()
            throw err
          }
          if (!freshDek) return reopen()
          if (freshDek.key !== activeDek.key) {
            currentResult = timer.run(currentResult, remaining, [freshDek], aadContext)
            remaining = remaining.filter((rule) => isUnopenedEnvelope(currentResult, payload, rule.field))
            activeDek = freshDek
            if (!remaining.length) {
              if (status) status.readKeyAvailable = status.readKeyAvailable !== false
              return currentResult
            }
          }
        }
        let otherDeks: TenantDek[]
        try {
          otherDeks = await this.getOtherReadDeks(plan.keyId, activeDek)
        } catch (err) {
          if (isUnavailableKeyLookupKept(err)) return keepStored()
          throw err
        }
        if (!otherDeks.length) return finish(currentResult)
        debug('🔓 decrypt_entity.other_keys', { entityId: plan.entityId, tenantId: plan.tenantId, fields: remaining.length })
        return finish(timer.run(currentResult, remaining, otherDeks, aadContext))
      },
    }
  }

  /**
   * @internal Synchronous per-row decryptor for one entity and scope: policy and read keys are
   * resolved once, then every row follows {@link decryptEntityPayload} (same try order, errors,
   * kept-stored reads, and one decrypt-duration sample per row). A row that does not open under
   * the current key reports `needsSlowPath` and its `finish()` checks for a rotated current key
   * and tries the other read keys; with no usable current key it reads the row through
   * `decryptEntityPayload`, which resolves the keys again. Use it for one scan and drop it: a key
   * revoked mid-scan keeps opening rows until then. A service whose `decryptEntityPayload` or
   * `getDek` is overridden or patched receives every row through `decryptEntityPayload`. A `Proxy`
   * that intercepts `decryptEntityPayload` must forward or hide `createFieldDecryptor` itself.
   */
  async createFieldDecryptor(
    entityId: string,
    tenantId: string | null | undefined,
    organizationId?: string | null,
    options?: { em?: EntityManager; trx?: KyselyPolicyExecutor },
  ): Promise<TenantFieldDecryptor> {
    if (
      this.decryptEntityPayload !== TenantDataEncryptionService.#originalDecryptEntityPayload
      || this.usesOverriddenGetDek()
    ) {
      return {
        decrypt: (payload) => ({
          payload,
          needsSlowPath: true,
          finish: () => this.decryptEntityPayload(entityId, payload, tenantId, organizationId, options),
        }),
      }
    }
    const plan = await this.prepareEntityDecrypt(entityId, tenantId, organizationId, options)
    if (plan.kind === 'skip') return { decrypt: (payload) => ({ payload, needsSlowPath: false }) }
    const metricsActive = isEncryptionMetricsActive()
    const untimed = metricsActive ? null : this.createDecryptTimer(false)
    return {
      decrypt: (payload) => {
        const timer = untimed ?? this.createDecryptTimer(true)
        const reopen = () => {
          timer.discard()
          return this.decryptEntityPayload(entityId, payload, tenantId, organizationId, options)
        }
        let outcome: TenantFieldDecryptResult
        try {
          outcome = this.openEntityRow(plan, payload, timer, undefined, reopen)
        } catch (err) {
          timer.record()
          throw err
        }
        if (!outcome.needsSlowPath) {
          timer.record()
          return outcome
        }
        const resume = outcome.finish
        return {
          payload,
          needsSlowPath: true,
          finish: async () => {
            try {
              return await resume()
            } finally {
              timer.record()
            }
          },
        }
      },
    }
  }

  async decryptEntityPayload(
    entityId: string,
    payload: Record<string, unknown>,
    tenantId: string | null | undefined,
    organizationId?: string | null,
    options?: { em?: EntityManager; trx?: KyselyPolicyExecutor; status?: DecryptStatus; recordId?: string | null }
  ): Promise<Record<string, unknown>> {
    const plan = await this.prepareEntityDecrypt(entityId, tenantId, organizationId, options)
    if (plan.kind === 'skip') return payload
    const timer = this.createDecryptTimer()
    try {
      const outcome = this.openEntityRow(plan, payload, timer, options?.status, undefined, options?.recordId)
      return outcome.needsSlowPath ? await outcome.finish() : outcome.payload
    } finally {
      timer.record()
    }
  }
}

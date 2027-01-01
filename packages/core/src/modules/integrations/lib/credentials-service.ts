import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { decryptWithAesGcm, encryptWithAesGcm, isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  createKmsService,
  resolveEncryptionMode,
  resolveReadDeks,
  resolveWriteDek,
  type KmsService,
  type TenantDek,
} from '@open-mercato/shared/lib/encryption/kms'
import { runWithSealedReadsKept } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { withHeldCurrentDek } from '@open-mercato/shared/lib/encryption/heldKeyKms'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  parseDecryptedFieldValue,
  type TenantDataEncryptionService,
} from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  getBundle,
  getIntegration,
  resolveIntegrationCredentialsSchema,
  type IntegrationScope,
} from '@open-mercato/shared/modules/integrations/types'
import { upsertCanonicalEncryptionMap } from '../../entities/lib/encryption-maps'
import { IntegrationCredentials } from '../data/entities'
import { OAUTH_GRANT_ROW_SUFFIX } from './oauth/grant-blob'
import { ENCRYPTED_CREDENTIALS_BLOB_KEY } from '@open-mercato/shared/lib/encryption/integrationCredentialsEnvelope'

const CREDENTIALS_ENCRYPTION_ENTITY_ID = 'integrations:integration_credentials'
const CREDENTIALS_ENCRYPTION_FIELDS = [{ field: 'credentials' }]
const CREDENTIAL_ROW_ORDER = { updatedAt: 'desc', id: 'asc' } as const
const CREDENTIAL_LOCK_SQL = `
  select pg_advisory_xact_lock(hashtextextended(
    'integrations:credentials:' || jsonb_build_array(?::uuid, ?::uuid, ?::text, ?::uuid)::text, 0
  ))
`

const credentialsAuditLogger = createLogger('integrations').child({ component: 'credentials-audit' })

export type CredentialsReadOptions = {
  caller?: string
}

function inferCredentialReadCaller(): string {
  const stack = new Error().stack
  if (!stack) return 'unknown'
  const lines = stack.split('\n').slice(2)
  for (const line of lines) {
    if (
      line.includes('credentials-service.')
      || line.includes('node:internal')
      || line.includes('inferCredentialReadCaller')
      || line.includes('logCredentialRead')
    ) {
      continue
    }
    const trimmed = line.trim().replace(/^at\s+/, '')
    if (trimmed) return trimmed.slice(0, 200)
  }
  return 'unknown'
}

function logCredentialRead(input: {
  operation: 'getRaw' | 'resolve' | 'resolveById'
  integrationId: string
  scope: IntegrationScope
  found: boolean
  caller?: string
  rowId?: string
}): void {
  try {
    credentialsAuditLogger.info('integrations.credentials.read', {
      event: 'integrations.credentials.read',
      operation: input.operation,
      integrationId: input.integrationId,
      tenantId: input.scope.tenantId,
      organizationId: input.scope.organizationId,
      userId: input.scope.userId ?? null,
      ...(input.rowId ? { rowId: input.rowId } : {}),
      found: input.found,
      caller: input.caller ?? inferCredentialReadCaller(),
      timestamp: new Date().toISOString(),
    })
  } catch {
    // Audit logging must never break credential resolution.
  }
}

export class CredentialsAccessDeniedError extends Error {
  constructor(
    readonly integrationId: string,
    readonly caller: string,
  ) {
    super(`[internal] Caller "${caller}" is not permitted to access integration "${integrationId}"`)
    this.name = 'CredentialsAccessDeniedError'
  }
}

/**
 * Raised when integration credentials cannot be encrypted or decrypted because
 * no tenant DEK is available — typically a production deployment with neither
 * Vault nor `TENANT_DATA_ENCRYPTION_FALLBACK_KEY` (or equivalent env vars)
 * configured. The credentials path deliberately fails closed instead of using
 * a hardcoded fallback secret; see security tracker finding #7.
 */
export type CredentialsEncryptionUnavailableReason = 'no-dek' | 'sealed-while-disabled' | 'undecryptable'

const CREDENTIALS_ENCRYPTION_REMEDY: Record<CredentialsEncryptionUnavailableReason, string> = {
  'no-dek':
    'no tenant DEK is available. Configure Vault (VAULT_ADDR/VAULT_TOKEN) or ' +
    'set TENANT_DATA_ENCRYPTION_FALLBACK_KEY in the environment.',
  'sealed-while-disabled':
    'they were sealed while TENANT_DATA_ENCRYPTION was on and it is now off, so no key can open ' +
    'them. Re-enable TENANT_DATA_ENCRYPTION to read them again, or re-enter the credentials — ' +
    'saving them while the toggle is off stores them in the clear. Note that ' +
    '`mercato entities decrypt-database` does not reach this blob: it decrypts the columns an ' +
    'encryption map covers, and this envelope sits inside the decrypted value.',
  undecryptable:
    'no available key opens the stored credentials (for example after the encryption key was ' +
    'changed). Re-enter the credentials to store them under the current key.',
}

const CREDENTIALS_ENCRYPTION_UNAVAILABLE_CODE = 'CREDENTIALS_ENCRYPTION_UNAVAILABLE'

export class CredentialsEncryptionUnavailableError extends Error {
  readonly code = CREDENTIALS_ENCRYPTION_UNAVAILABLE_CODE
  readonly reason: CredentialsEncryptionUnavailableReason
  constructor(tenantId: string, reason: CredentialsEncryptionUnavailableReason = 'no-dek', options?: { cause?: unknown }) {
    super(
      `Cannot encrypt or decrypt integration credentials for tenant ${tenantId}: ` +
        CREDENTIALS_ENCRYPTION_REMEDY[reason],
      options?.cause === undefined ? undefined : { cause: options.cause },
    )
    this.name = 'CredentialsEncryptionUnavailableError'
    this.reason = reason
  }
}

/**
 * Recognises the error by its `code` and `reason`, not by `instanceof`: a production Next.js build
 * bundles this module more than once, so the service resolved from DI and the route that catches its
 * error can hold different copies of the class, and `instanceof` is then always false.
 */
export function isCredentialsEncryptionUnavailableError(error: unknown): error is CredentialsEncryptionUnavailableError {
  if (error instanceof CredentialsEncryptionUnavailableError) return true
  if (!(error instanceof Error)) return false
  const candidate = error as Error & { code?: unknown; reason?: unknown }
  return candidate.code === CREDENTIALS_ENCRYPTION_UNAVAILABLE_CODE
    && typeof candidate.reason === 'string'
    && Object.prototype.hasOwnProperty.call(CREDENTIALS_ENCRYPTION_REMEDY, candidate.reason)
}

/**
 * The one unavailable-reason an operator can act on without restoring a key: the blob predates
 * `TENANT_DATA_ENCRYPTION=no` and no key exists to open it, so re-entering the credentials is the
 * only way forward. The admin credentials route degrades to an empty form on this so that the
 * re-entry is possible at all; `no-dek` (encryption on, KMS unreachable) still fails closed.
 */
export function isCredentialsSealedWhileDisabledError(error: unknown): boolean {
  return isCredentialsEncryptionUnavailableError(error) && error.reason === 'sealed-while-disabled'
}

/**
 * The stored credentials are sealed and no read key opens them although the tenant's current key was
 * in hand (a wrong or changed key, not an outage). The admin form loads empty and accepts a full
 * replacement; merges onto the unreadable blob are refused.
 */
export function isCredentialsUndecryptableError(error: unknown): boolean {
  return isCredentialsEncryptionUnavailableError(error) && error.reason === 'undecryptable'
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Build the where-filter for credential lookups.
 *
 * Per-user scoping (added 2026-05-26): when `scope.userId` is set, the filter
 * matches the row owned by that user — different users on the same tenant get
 * their OWN row for the same provider. When `scope.userId` is `undefined` /
 * `null`, the filter matches tenant-wide credentials (existing behaviour,
 * e.g. shared Stripe/Akeneo API keys).
 *
 * The partial unique index `integration_credentials_user_lookup_idx` enforces
 * uniqueness across `(integration_id, organization_id, tenant_id, user_id)`
 * when `user_id IS NOT NULL`.
 */
export function buildCredentialsFilter(integrationId: string, scope: IntegrationScope) {
  const base = {
    integrationId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
    credentialKey: null,
  } as Record<string, unknown>
  if (scope.userId) {
    base.userId = scope.userId
  } else {
    base.userId = null
  }
  return base
}

/**
 * @internal True for an id ending in the `__oauth_grant` suffix, which is reserved for OAuth grant
 * rows: no integration or bundle id may end in it.
 */
export function isReservedOAuthGrantId(id: string): boolean {
  return id.endsWith(OAUTH_GRANT_ROW_SUFFIX)
}

/**
 * @internal The bundle whose credentials an integration falls through to, or `null` when it has none
 * or its `bundleId` ends in the reserved `__oauth_grant` suffix, so no child integration reads another
 * owner's OAuth grant row through its bundle.
 */
export function bundleFallthroughId(integrationId: string): string | null {
  const bundleId = getIntegration(integrationId)?.bundleId
  if (!bundleId || isReservedOAuthGrantId(bundleId)) return null
  return bundleId
}

type LockedCredentials = {
  resolve(integrationId: string, scope: IntegrationScope): Promise<Record<string, unknown> | null>
  resolveUpdatedAt(integrationId: string, scope: IntegrationScope): Promise<Date | null>
  save(integrationId: string, credentials: Record<string, unknown>, scope: IntegrationScope): Promise<void>
}

type EncryptionMapCacheInvalidator = Pick<TenantDataEncryptionService, 'invalidateMap'>

/**
 * The encryption service a credentials service is given: the map invalidator and, optionally, the
 * write-key resolver. With `requireWriteDek` present the credentials write key comes from it (D55).
 * The optional `getHeldCurrentDek` is `@internal`: when present, credential reads count the current
 * key the process holds in the service's process-wide key maps as in hand (D55); a replacement may
 * omit it.
 */
export type CredentialsEncryptionService = EncryptionMapCacheInvalidator
  & Partial<Pick<TenantDataEncryptionService, 'requireWriteDek' | 'getHeldCurrentDek'>>

export type CredentialsWriteOptions = {
  deferAfterCommit?: (callback: () => void | Promise<void>) => void
  /**
   * @internal `'always'` (default) upserts the scope's credentials encryption map on every write.
   * `'when-not-canonical'` first reads the scope's live exact-scope map with a plain `SELECT` and
   * upserts it, and registers its invalidation, only when it is missing, inactive or differs from
   * the canonical field list, so a write over a canonical map never takes the map row's lock.
   */
  ensureEncryptionMap?: 'always' | 'when-not-canonical'
}

async function isCredentialsEncryptionMapCanonical(em: EntityManager, scope: IntegrationScope): Promise<boolean> {
  const rows = await em.execute<Array<{ id: string }>>(
    `
      select "id"
      from "encryption_maps"
      where "entity_id" = ?
        and "tenant_id" is not distinct from ?
        and "organization_id" is not distinct from ?
        and "deleted_at" is null
        and "is_active" = true
        and "fields_json" = ?::jsonb
      limit 1
    `,
    [
      CREDENTIALS_ENCRYPTION_ENTITY_ID,
      scope.tenantId,
      scope.organizationId,
      JSON.stringify(CREDENTIALS_ENCRYPTION_FIELDS),
    ],
  )
  return rows.length > 0
}

export async function ensureCredentialsEncryptionMap(
  em: EntityManager,
  scope: IntegrationScope,
  encryptionService?: EncryptionMapCacheInvalidator | null,
  options?: CredentialsWriteOptions,
): Promise<void> {
  if (
    options?.ensureEncryptionMap === 'when-not-canonical'
    && await isCredentialsEncryptionMapCanonical(em, scope)
  ) {
    return
  }
  await upsertCanonicalEncryptionMap(em, {
    entityId: CREDENTIALS_ENCRYPTION_ENTITY_ID,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    fields: CREDENTIALS_ENCRYPTION_FIELDS,
    isActive: true,
  })
  const invalidator = encryptionService ?? resolveTenantEncryptionService(em)
  if (!invalidator) return
  const invalidate = () => invalidator.invalidateMap(
    CREDENTIALS_ENCRYPTION_ENTITY_ID, scope.tenantId, scope.organizationId,
  )
  if (options?.deferAfterCommit) options.deferAfterCommit(invalidate)
  else await invalidate()
}

type CredentialsReadKeys = { kind: 'keys'; keys: string[] } | { kind: 'none' }

const readKeyLogger = createLogger('integrations').child({ component: 'credentials-read-keys' })

async function resolveCredentialsReadKeys(kms: KmsService, tenantId: string): Promise<CredentialsReadKeys> {
  try {
    const keys = (await resolveReadDeks(kms, tenantId)).map((dek) => dek.key).filter((key) => Boolean(key))
    return keys.length > 0 ? { kind: 'keys', keys } : { kind: 'none' }
  } catch (err) {
    readKeyLogger.warn('Tenant key lookup failed; integration credentials cannot be opened', { tenantId, err })
    reportTelemetryError(err, { module: 'integrations', code: 'integrations.credentials_key_lookup_failed', attributes: { tenantId } })
    return { kind: 'none' }
  }
}

function isCurrentKeyInHand(kms: KmsService, tenantId: string): boolean {
  if (typeof kms.getTenantReadDeks !== 'function') return true
  if (kms.readKeyListingIsComplete === true) return true
  return Boolean(kms.getCachedTenantDek?.(tenantId)?.key)
}

function openOuterCredentialsLayer(stored: string, keys: string[]): Record<string, unknown> | null {
  for (const key of keys) {
    const decrypted = decryptWithAesGcm(stored, key)
    if (decrypted === null) continue
    const parsed = parseDecryptedFieldValue(decrypted)
    if (isRecordValue(parsed)) return parsed
  }
  return null
}

function openCredentialsEnvelope(envelope: string, keys: string[]): Record<string, unknown> | null {
  for (const key of keys) {
    const decrypted = decryptWithAesGcm(envelope, key)
    if (decrypted === null) continue
    const opened = parseDecryptedCredentialsBlob(decrypted)
    if (opened) return opened
  }
  return null
}

type StoredCredentialsOutcome =
  | { kind: 'open'; record: Record<string, unknown> }
  | { kind: 'not_record' }
  | {
      kind: 'unavailable'
      layer: 'outer' | 'envelope'
      reason: CredentialsEncryptionUnavailableReason
    }

/**
 * The one ordered rule both credential readers follow: encryption off and a sealed value →
 * `sealed-while-disabled`; a still-sealed outer `credentials` layer is tried against the read keys;
 * a throwing lookup or an empty read-key list → `no-dek`; a key that opens the value wins; otherwise
 * `undecryptable` when the current key was in hand, `no-dek` when it was not. Never provisions a key.
 */
async function openStoredCredentials(
  stored: unknown,
  tenantId: string,
  kms: KmsService,
): Promise<StoredCredentialsOutcome> {
  const disabled = resolveEncryptionMode(kms) === 'disabled'
  let readKeys: CredentialsReadKeys | null = null
  const loadReadKeys = async () => {
    readKeys ??= await resolveCredentialsReadKeys(kms, tenantId)
    return readKeys
  }
  const unopened = (layer: 'outer' | 'envelope'): StoredCredentialsOutcome => ({
    kind: 'unavailable',
    layer,
    reason: isCurrentKeyInHand(kms, tenantId) ? 'undecryptable' : 'no-dek',
  })

  let record: Record<string, unknown> | null
  if (isEncryptedPayloadShape(stored)) {
    if (disabled) return { kind: 'unavailable', layer: 'outer', reason: 'sealed-while-disabled' }
    const keys = await loadReadKeys()
    if (keys.kind === 'none') return { kind: 'unavailable', layer: 'outer', reason: 'no-dek' }
    record = openOuterCredentialsLayer(stored as string, keys.keys)
    if (!record) return unopened('outer')
  } else {
    record = parseStoredCredentialsRecord(stored)
    if (!record) return { kind: 'not_record' }
  }

  const envelope = record[ENCRYPTED_CREDENTIALS_BLOB_KEY]
  if (typeof envelope !== 'string' || !envelope) return { kind: 'open', record }
  if (disabled) return { kind: 'unavailable', layer: 'envelope', reason: 'sealed-while-disabled' }
  const keys = await loadReadKeys()
  if (keys.kind === 'none') return { kind: 'unavailable', layer: 'envelope', reason: 'no-dek' }
  const opened = openCredentialsEnvelope(envelope, keys.keys)
  if (!opened) return unopened('envelope')
  return { kind: 'open', record: opened }
}

async function withCredentialWriteLock<T>(
  em: EntityManager,
  integrationId: string,
  scope: IntegrationScope,
  write: (tx: EntityManager) => Promise<T>,
): Promise<T> {
  const lockedWrite = async (tx: EntityManager) => {
    await tx.execute(CREDENTIAL_LOCK_SQL, [scope.tenantId, scope.organizationId, integrationId, scope.userId || null])
    return write(tx)
  }
  return em.isInTransaction() ? lockedWrite(em) : em.transactional(lockedWrite)
}

function buildCredentialRowFilter(rowId: string, integrationId: string, scope: IntegrationScope) {
  return {
    id: rowId,
    integrationId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    userId: scope.userId || null,
    deletedAt: null,
  }
}

function retireCredentialRows(rows: IntegrationCredentials[]): void {
  const deletedAt = new Date()
  for (const row of rows) {
    row.credentials = {}
    row.deletedAt = deletedAt
  }
}

/**
 * @internal Blanks and soft-deletes every live row in the strict scope. The lookup loads only
 * `id`, `tenantId` and `organizationId`, so erasure needs no credential DEK. It runs with sealed
 * reads kept, so an unavailable tenant key (a KMS outage) never blocks erasure: the rows are blanked,
 * never shown. Returns `false` when no live row exists.
 */
export async function eraseIntegrationCredentials(
  em: EntityManager,
  integrationId: string,
  scope: IntegrationScope,
): Promise<boolean> {
  return withCredentialWriteLock(em, integrationId, scope, async (tx) => {
    const rows = await runWithSealedReadsKept(
      () => findWithDecryption(
        tx,
        IntegrationCredentials,
        buildCredentialsFilter(integrationId, scope),
        { fields: ['id', 'tenantId', 'organizationId'] },
        scope,
      ),
      { driverOutage: true },
    )
    if (rows.length === 0) return false
    retireCredentialRows(rows.map((row) => tx.getReference(IntegrationCredentials, row.id)))
    await tx.flush()
    return true
  })
}

/** @internal Outcome of {@link readCredentialRowLayered}, one per encryption layer that can fail. */
export type LayeredCredentialRead<T> =
  | { kind: 'none' }
  | { kind: 'field_ciphertext'; rowId: string }
  | { kind: 'no_dek'; rowId: string; reason: Exclude<CredentialsEncryptionUnavailableReason, 'undecryptable'> }
  | { kind: 'envelope_undecryptable'; rowId: string }
  | { kind: 'invalid'; rowId: string; cause: 'parse' | 'schema' }
  | { kind: 'ok'; rowId: string; value: T }

function parseStoredCredentialsRecord(value: unknown): Record<string, unknown> | null {
  if (isRecordValue(value)) return value
  if (typeof value !== 'string') return null
  const parsed = parseDecryptedFieldValue(value)
  return isRecordValue(parsed) ? parsed : null
}

function parseDecryptedCredentialsBlob(decrypted: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(decrypted)
    return isRecordValue(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * @internal Reads the strict live row (no bundle or user→tenant fallthrough) and reports which
 * layer could not be opened, by the same ordered rule as `getRaw`: field-level ciphertext no read
 * key opens while the current key is not in hand (`field_ciphertext`), no usable read key or a
 * sealed value with encryption off (`no_dek`), a value no read key opens although the current key
 * was in hand (`envelope_undecryptable`), or a value that is not a JSON object or that `validate`
 * rejects. The read keys come from `kms` only.
 */
export async function readCredentialRowLayered<T>(
  em: EntityManager,
  integrationId: string,
  scope: IntegrationScope,
  options: { kms: KmsService; validate: (value: Record<string, unknown>) => T | null },
): Promise<LayeredCredentialRead<T>> {
  const row = await findOneWithDecryption(
    em,
    IntegrationCredentials,
    buildCredentialsFilter(integrationId, scope),
    { orderBy: CREDENTIAL_ROW_ORDER },
    scope,
  )
  if (!row) return { kind: 'none' }
  const rowId = row.id
  const outcome = await openStoredCredentials(row.credentials, scope.tenantId, options.kms)
  if (outcome.kind === 'not_record') return { kind: 'invalid', rowId, cause: 'parse' }
  if (outcome.kind === 'unavailable') {
    if (outcome.reason === 'undecryptable') return { kind: 'envelope_undecryptable', rowId }
    if (outcome.layer === 'outer' && outcome.reason === 'no-dek') return { kind: 'field_ciphertext', rowId }
    return { kind: 'no_dek', rowId, reason: outcome.reason }
  }

  const validated = options.validate(outcome.record)
  if (validated === null) return { kind: 'invalid', rowId, cause: 'schema' }
  return { kind: 'ok', rowId, value: validated }
}

/**
 * `encryptionService` is the map invalidator and, when it has `requireWriteDek`, the source of the
 * credentials write key (the DI `tenantEncryptionService`, whose key maps are process-wide, D55).
 * The third parameter is `@internal`: its `kms` replaces the per-call `createKmsService()` of the
 * read keys and, only when `encryptionService` has no `requireWriteDek`, resolves the write key
 * directly (tests and callers outside an app container). Without either, the write key comes from
 * the encryption service resolved for `em`.
 */
export function createCredentialsService(
  em: EntityManager,
  encryptionService?: CredentialsEncryptionService | null,
  options?: { kms?: KmsService },
) {

  /**
   * The read KMS also counts the current key the process holds in the encryption service's
   * process-wide key maps (D55), so a Vault-sealed blob opens during an outage when the process holds
   * its key although this per-call KMS does not. With an explicit `kms` only a passed service counts.
   */
  function credentialsKms(): KmsService {
    const source = encryptionService?.getHeldCurrentDek
      ? encryptionService
      : options?.kms ? null : resolveTenantEncryptionService(em)
    return withHeldCurrentDek(options?.kms ?? createKmsService(), source)
  }

  async function lookupCredentialsWriteDek(tenantId: string): Promise<TenantDek | null> {
    if (encryptionService?.requireWriteDek) return encryptionService.requireWriteDek(tenantId, { secret: true })
    if (options?.kms) return resolveWriteDek(options.kms, tenantId, { createIfMissing: true })
    const service = resolveTenantEncryptionService(em)
    if (service) return service.requireWriteDek(tenantId, { secret: true })
    return resolveWriteDek(createKmsService(), tenantId, { createIfMissing: true })
  }

  /**
   * Resolve the DEK a credentials write seals with, or `null` when the operator has switched tenant
   * data encryption off. An outage must not downgrade a secret to plaintext, so a missing key, an
   * `EncryptionUnavailableError` and a KMS throw all become `CredentialsEncryptionUnavailableError`
   * (`no-dek`). Reads never come through here: they use the read keys and never provision.
   */
  async function resolveCredentialsWriteDek(scope: IntegrationScope): Promise<string | null> {
    if (!isTenantDataEncryptionEnabled()) return null

    let dek: TenantDek | null
    try {
      dek = await lookupCredentialsWriteDek(scope.tenantId)
    } catch (error) {
      throw new CredentialsEncryptionUnavailableError(scope.tenantId, 'no-dek', { cause: error })
    }
    if (dek?.key) return dek.key

    throw new CredentialsEncryptionUnavailableError(scope.tenantId)
  }

  async function encryptCredentialsBlob(
    credentials: Record<string, unknown>,
    scope: IntegrationScope,
  ): Promise<Record<string, unknown>> {
    const dek = await resolveCredentialsWriteDek(scope)
    if (!dek) return credentials
    const payload = encryptWithAesGcm(JSON.stringify(credentials), dek)
    return { [ENCRYPTED_CREDENTIALS_BLOB_KEY]: payload.value }
  }

  async function decryptCredentialsBlob(
    credentialsInput: unknown,
    scope: IntegrationScope,
  ): Promise<Record<string, unknown>> {
    const outcome = await openStoredCredentials(credentialsInput, scope.tenantId, credentialsKms())
    if (outcome.kind === 'not_record') return {}
    if (outcome.kind === 'unavailable') {
      throw new CredentialsEncryptionUnavailableError(scope.tenantId, outcome.reason)
    }
    return outcome.record
  }

  /**
   * Loads the credentials row for `filterScope`. The row load decrypts the row's encrypted columns,
   * so a tenant key that is unavailable surfaces here as `EncryptionUnavailableError` (D49); it is
   * reported as `CredentialsEncryptionUnavailableError` (`no-dek`), like an unavailable key for the
   * blob inside, so callers answer an outage, not a credentials problem.
   */
  async function loadCredentialRow(integrationId: string, filterScope: IntegrationScope, scope: IntegrationScope) {
    return reportRowLoadOutage(scope, () => findOneWithDecryption(
      em,
      IntegrationCredentials,
      buildCredentialsFilter(integrationId, filterScope),
      { orderBy: CREDENTIAL_ROW_ORDER },
      scope,
    ))
  }

  async function reportRowLoadOutage<T>(scope: IntegrationScope, load: () => Promise<T>): Promise<T> {
    try {
      return await load()
    } catch (error) {
      if (isEncryptionUnavailableError(error)) {
        throw new CredentialsEncryptionUnavailableError(scope.tenantId, 'no-dek', { cause: error })
      }
      throw error
    }
  }

  return {
    async resolveForList(
      integrationIds: string[],
      scope: IntegrationScope,
      readOptions?: CredentialsReadOptions,
    ) {
      const ids = new Set(integrationIds)
      for (const id of integrationIds) {
        const bundleId = bundleFallthroughId(id)
        if (bundleId) ids.add(bundleId)
      }
      const rowsById = new Map<string, IntegrationCredentials>()
      let readIndividually = Boolean(scope.userId)
      if (ids.size && !readIndividually) {
        try {
          const rows = await findWithDecryption(em, IntegrationCredentials, {
            ...buildCredentialsFilter('', scope),
            integrationId: { $in: [...ids] },
          }, { orderBy: CREDENTIAL_ROW_ORDER }, scope)
          for (const row of rows) {
            if (!rowsById.has(row.integrationId)) rowsById.set(row.integrationId, row)
          }
        } catch (error) {
          if (!isEncryptionUnavailableError(error)) throw error
          readIndividually = true
        }
      }
      const resolved = new Map<string, Promise<Record<string, unknown> | null>>()
      for (const id of integrationIds) {
        const row = rowsById.get(id) ?? rowsById.get(bundleFallthroughId(id) ?? '')
        resolved.set(id, readIndividually
          ? this.resolve(id, scope, readOptions)
          : row
            ? decryptCredentialsBlob(row.credentials, scope).then((decrypted) => {
                logCredentialRead({ operation: 'resolve', integrationId: id, scope, found: true, caller: readOptions?.caller })
                return decrypted
              })
            : Promise.resolve().then(() => {
                logCredentialRead({ operation: 'resolve', integrationId: id, scope, found: false, caller: readOptions?.caller })
                return null
              }))
      }
      return resolved
    },

    async withLockedEdit<Result>(
      integrationId: string,
      scope: IntegrationScope,
      edit: (service: LockedCredentials) => Promise<Result>,
    ): Promise<Result> {
      const ids = [...new Set([integrationId, bundleFallthroughId(integrationId)])]
        .filter((id): id is string => Boolean(id))
        .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
      return em.transactional(async (tx) => {
        for (const id of ids) {
          await tx.execute(CREDENTIAL_LOCK_SQL, [scope.tenantId, scope.organizationId, id, scope.userId ?? null])
        }
        return edit(createCredentialsService(tx, encryptionService, options))
      }, { clear: true })
    },

    async getRaw(
      integrationId: string,
      scope: IntegrationScope,
      options?: CredentialsReadOptions,
    ): Promise<Record<string, unknown> | null> {
      let row = await loadCredentialRow(integrationId, scope, scope)
      // Spec 2026-05-21 (email-integration-foundation) "Hub credentials store":
      // per-user secrets resolve as `WHERE user_id = currentUser.id OR user_id IS NULL`.
      // A user-scoped read of a TENANT-WIDE integration (sync_excel, Stripe, Akeneo,
      // S3, the channel OAuth *client* config) MUST still find the shared
      // `user_id = NULL` row — the per-user row takes precedence, and we only fall
      // back to the tenant-wide row when the user has none of their own. Writes stay
      // strict (`save` uses the unmodified filter) so a per-user save never clobbers
      // the shared credential.
      if (!row && scope.userId) {
        row = await loadCredentialRow(integrationId, { ...scope, userId: null }, scope)
      }
      if (!row) {
        logCredentialRead({ operation: 'getRaw', integrationId, scope, found: false, caller: options?.caller })
        return null
      }
      const decrypted = await decryptCredentialsBlob(row.credentials, scope)
      logCredentialRead({ operation: 'getRaw', integrationId, scope, found: true, caller: options?.caller })
      return decrypted
    },

    async getRowUpdatedAt(integrationId: string, scope: IntegrationScope): Promise<Date | null> {
      let row = await loadCredentialRow(integrationId, scope, scope)
      if (!row && scope.userId) {
        row = await loadCredentialRow(integrationId, { ...scope, userId: null }, scope)
      }
      return row?.updatedAt ?? null
    },

    /**
     * Resolve the persisted `updated_at` version for the credentials a caller
     * would read via {@link resolve} (direct row first, then the bundle
     * fallthrough). Returns `null` when no credentials row exists yet — the
     * optimistic-lock guard treats a missing current version as "no conflict".
     * A `bundleId` ending in the reserved `__oauth_grant` suffix is never followed.
     */
    async resolveUpdatedAt(integrationId: string, scope: IntegrationScope): Promise<Date | null> {
      const direct = await this.getRowUpdatedAt(integrationId, scope)
      if (direct) return direct

      const bundleId = bundleFallthroughId(integrationId)
      if (!bundleId) return null
      return this.getRowUpdatedAt(bundleId, scope)
    },

    /**
     * The integration's own credentials, else its bundle's. A `bundleId` ending in the reserved
     * `__oauth_grant` suffix is never followed.
     */
    async resolve(
      integrationId: string,
      scope: IntegrationScope,
      options?: CredentialsReadOptions,
    ): Promise<Record<string, unknown> | null> {
      const direct = await this.getRaw(integrationId, scope, options)
      if (direct) return direct

      const bundleId = bundleFallthroughId(integrationId)
      if (!bundleId) return null
      return this.getRaw(bundleId, scope, options)
    },

    async save(
      integrationId: string,
      credentials: Record<string, unknown>,
      scope: IntegrationScope,
      options?: CredentialsWriteOptions,
    ): Promise<void> {
      const encryptedCredentials = await encryptCredentialsBlob(credentials, scope)
      await ensureCredentialsEncryptionMap(em, scope, encryptionService, options)

      await withCredentialWriteLock(em, integrationId, scope, async (tx) => {
        const [current, ...duplicates] = await findWithDecryption(
          tx,
          IntegrationCredentials,
          buildCredentialsFilter(integrationId, scope),
          { orderBy: CREDENTIAL_ROW_ORDER, refresh: true },
          scope,
        )

        if (current) {
          current.credentials = encryptedCredentials
          retireCredentialRows(duplicates)
          await tx.flush()
          return
        }

        const created = tx.create(IntegrationCredentials, {
          integrationId,
          credentials: encryptedCredentials,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          ...(scope.userId ? { userId: scope.userId } : {}),
        })
        await tx.persist(created).flush()
      })
    },

    /**
     * Reads exactly the row `rowId` of this integration in this scope, with no
     * user-to-tenant or bundle fallthrough.
     */
    async resolveById(
      rowId: string,
      integrationId: string,
      scope: IntegrationScope,
      options?: CredentialsReadOptions,
    ): Promise<Record<string, unknown> | null> {
      const row = await reportRowLoadOutage(scope, () => findOneWithDecryption(
        em,
        IntegrationCredentials,
        buildCredentialRowFilter(rowId, integrationId, scope),
        { refresh: true },
        scope,
      ))
      if (!row) {
        logCredentialRead({ operation: 'resolveById', integrationId, scope, rowId, found: false, caller: options?.caller })
        return null
      }
      const decrypted = await decryptCredentialsBlob(row.credentials, scope)
      logCredentialRead({ operation: 'resolveById', integrationId, scope, rowId, found: true, caller: options?.caller })
      return decrypted
    },

    async hasInstance(
      rowId: string,
      integrationId: string,
      instanceKey: string,
      scope: IntegrationScope,
    ): Promise<boolean> {
      return (await em.count(IntegrationCredentials, {
        ...buildCredentialRowFilter(rowId, integrationId, scope),
        credentialKey: instanceKey,
      })) > 0
    },

    /** Overwrites the row `rowId`. Returns `false` when this scope has no such live row. */
    async saveById(
      rowId: string,
      integrationId: string,
      credentials: Record<string, unknown>,
      scope: IntegrationScope,
    ): Promise<boolean> {
      const encryptedCredentials = await encryptCredentialsBlob(credentials, scope)
      await ensureCredentialsEncryptionMap(em, scope, encryptionService)

      return withCredentialWriteLock(em, integrationId, scope, async (tx) => {
        const row = await findOneWithDecryption(
          tx,
          IntegrationCredentials,
          buildCredentialRowFilter(rowId, integrationId, scope),
          { refresh: true },
          scope,
        )
        if (!row) return false
        row.credentials = encryptedCredentials
        await tx.flush()
        return true
      })
    },

    /**
     * Creates or overwrites the instance row identified by `instanceKey` and returns its row id.
     * Instance rows are invisible to the scope-based methods.
     */
    async saveInstance(
      integrationId: string,
      instanceKey: string,
      credentials: Record<string, unknown>,
      scope: IntegrationScope,
    ): Promise<string> {
      const encryptedCredentials = await encryptCredentialsBlob(credentials, scope)
      await ensureCredentialsEncryptionMap(em, scope, encryptionService)

      return withCredentialWriteLock(em, integrationId, scope, async (tx) => {
        const current = await findOneWithDecryption(
          tx,
          IntegrationCredentials,
          { ...buildCredentialsFilter(integrationId, scope), credentialKey: instanceKey },
          { refresh: true },
          scope,
        )
        if (current) {
          current.credentials = encryptedCredentials
          await tx.flush()
          return current.id
        }

        const created = tx.create(IntegrationCredentials, {
          id: randomUUID(),
          integrationId,
          credentialKey: instanceKey,
          credentials: encryptedCredentials,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          ...(scope.userId ? { userId: scope.userId } : {}),
        })
        await tx.persist(created).flush()
        return created.id
      })
    },

    async saveField(
      integrationId: string,
      fieldKey: string,
      value: unknown,
      scope: IntegrationScope,
      options?: CredentialsWriteOptions,
    ): Promise<Record<string, unknown>> {
      const current = (await this.getRaw(integrationId, scope)) ?? {}
      const updated = { ...current, [fieldKey]: value }
      await this.save(integrationId, updated, scope, options)
      return updated
    },

    getSchema(integrationId: string) {
      const definition = getIntegration(integrationId)
      if (!definition) return undefined

      if (definition.bundleId) {
        const bundle = getBundle(definition.bundleId)
        return bundle?.credentials ?? resolveIntegrationCredentialsSchema(integrationId)
      }

      return definition.credentials ?? resolveIntegrationCredentialsSchema(integrationId)
    },

    /**
     * Hard-deletes every per-user credential row for `userId` in `tenantId`,
     * including soft-deleted rows. Never touches tenant-wide (`user_id IS NULL`) rows.
     */
    async deleteForUser(params: {
      tenantId: string
      userId: string
      organizationId?: string | null
    }): Promise<number> {
      const tenantId = typeof params.tenantId === 'string' ? params.tenantId.trim() : ''
      const userId = typeof params.userId === 'string' ? params.userId.trim() : ''
      const organizationId = typeof params.organizationId === 'string' ? params.organizationId.trim() : ''
      if (!tenantId || !userId) return 0
      return em.nativeDelete(IntegrationCredentials, {
        tenantId,
        userId,
        ...(organizationId ? { organizationId } : {}),
      })
    },
  }
}

type BuiltInCredentialsService = ReturnType<typeof createCredentialsService>
type CredentialExtensions = 'withLockedEdit' | 'resolveForList'

export type CredentialsService = Omit<BuiltInCredentialsService, CredentialExtensions>
  & Partial<Pick<BuiltInCredentialsService, CredentialExtensions>>

/**
 * Wrap a {@link CredentialsService} with a declared caller identity and an explicit
 * allowlist of integration IDs that caller may read. Reads outside the allowlist
 * throw {@link CredentialsAccessDeniedError}, and every read carries `caller` in
 * the credential audit log.
 */
export function createScopedCredentialsService(
  service: CredentialsService,
  policy: { caller: string; allowedIntegrations: readonly string[] },
): CredentialsService {
  const allowed = new Set(policy.allowedIntegrations)
  const assertAllowed = (integrationId: string) => {
    if (!allowed.has(integrationId)) {
      credentialsAuditLogger.warn('integrations.credentials.read_denied', {
        event: 'integrations.credentials.read_denied',
        integrationId,
        caller: policy.caller,
        timestamp: new Date().toISOString(),
      })
      throw new CredentialsAccessDeniedError(integrationId, policy.caller)
    }
  }
  return {
    ...service,
    async getRaw(integrationId, scope, options) {
      assertAllowed(integrationId)
      return service.getRaw(integrationId, scope, { caller: options?.caller ?? policy.caller })
    },
    async resolve(integrationId, scope, options) {
      assertAllowed(integrationId)
      return service.resolve(integrationId, scope, { caller: options?.caller ?? policy.caller })
    },
    async resolveById(rowId, integrationId, scope, options) {
      assertAllowed(integrationId)
      return service.resolveById(rowId, integrationId, scope, { caller: options?.caller ?? policy.caller })
    },
    async save(integrationId, credentials, scope, options) {
      assertAllowed(integrationId)
      return service.save(integrationId, credentials, scope, options)
    },
    async saveById(rowId, integrationId, credentials, scope) {
      assertAllowed(integrationId)
      return service.saveById(rowId, integrationId, credentials, scope)
    },
    async saveInstance(integrationId, instanceKey, credentials, scope) {
      assertAllowed(integrationId)
      return service.saveInstance(integrationId, instanceKey, credentials, scope)
    },
    async saveField(integrationId, fieldKey, value, scope, options) {
      assertAllowed(integrationId)
      return service.saveField(integrationId, fieldKey, value, scope, options)
    },
    ...(service.resolveForList
      ? {
          async resolveForList(integrationIds, scope, readOptions) {
            for (const id of integrationIds) {
              assertAllowed(id)
            }
            return service.resolveForList!(integrationIds, scope, {
              caller: readOptions?.caller ?? policy.caller,
            })
          },
        }
      : {}),
    ...(service.withLockedEdit
      ? {
          async withLockedEdit(integrationId, scope, edit) {
            assertAllowed(integrationId)
            return service.withLockedEdit!(integrationId, scope, (locked) => edit({
              async resolve(id, innerScope) {
                assertAllowed(id)
                return locked.resolve(id, innerScope)
              },
              async resolveUpdatedAt(id, innerScope) {
                assertAllowed(id)
                return locked.resolveUpdatedAt(id, innerScope)
              },
              async save(id, credentials, innerScope) {
                assertAllowed(id)
                return locked.save(id, credentials, innerScope)
              },
            }))
          },
        }
      : {}),
    async deleteForUser() {
      throw new CredentialsAccessDeniedError('*', policy.caller)
    },
  }
}

export type StoredCredentialsInspection =
  | { state: 'absent' }
  | { state: 'readable'; credentials: Record<string, unknown> }
  | { state: 'undecryptable' }

const inspectionLogger = createLogger('integrations').child({ component: 'credentials-inspection' })

/**
 * For preset and setup code that decides whether credentials already exist. Reads through `getRaw`
 * (the strict row) or `resolve` (with the bundle fallthrough). A blob no read key opens although
 * the current key was in hand is `undecryptable` (logged with the integration id), so the caller can
 * skip instead of saving over it; every other error, including `no-dek`, is rethrown.
 */
export async function inspectStoredCredentials(
  service: Pick<CredentialsService, 'getRaw'>,
  integrationId: string,
  scope: IntegrationScope,
  options: { via: 'getRaw' },
): Promise<StoredCredentialsInspection>
export async function inspectStoredCredentials(
  service: Pick<CredentialsService, 'resolve'>,
  integrationId: string,
  scope: IntegrationScope,
  options: { via: 'resolve' },
): Promise<StoredCredentialsInspection>
export async function inspectStoredCredentials(
  service: Partial<Pick<CredentialsService, 'getRaw' | 'resolve'>>,
  integrationId: string,
  scope: IntegrationScope,
  options: { via: 'getRaw' | 'resolve' },
): Promise<StoredCredentialsInspection> {
  const read = options.via === 'resolve' ? service.resolve : service.getRaw
  if (!read) throw new Error(`[internal] credentials service has no ${options.via}()`)
  try {
    const credentials = await read.call(service, integrationId, scope)
    return credentials ? { state: 'readable', credentials } : { state: 'absent' }
  } catch (error) {
    if (!isCredentialsUndecryptableError(error)) throw error
    inspectionLogger.warn(
      'Stored integration credentials cannot be opened with any available encryption key; they are '
        + 'left unchanged. Re-enter them in the integration settings.',
      { integrationId, tenantId: scope.tenantId, organizationId: scope.organizationId },
    )
    return { state: 'undecryptable' }
  }
}

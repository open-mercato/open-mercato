import { randomBytes, createHash } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { hash, compare } from 'bcryptjs'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { ApiKey } from '../data/entities'
import { createKmsService, resolveEncryptionMode } from '@open-mercato/shared/lib/encryption/kms'
import { encryptWithAesGcm, decryptWithAesGcm, looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { getSharedApiKeyAuthCache } from '@open-mercato/shared/lib/auth/apiKeyAuthCache'
import { isSessionOwnerEligibleByCheckers } from '@open-mercato/shared/lib/auth/sessionOwnerEligibility'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import {
  lockAuthorizationApiKeyRows,
  lockRoleWriterAuthorizationState,
} from '@open-mercato/core/modules/auth/lib/authorizationStateLocks'

const logger = createLogger('api_keys').child({ component: 'api-key-service' })

const BCRYPT_COST = 10

// =============================================================================
// Session Secret Encryption Helpers
// =============================================================================

/**
 * Seal an ephemeral session API key secret for storage in `session_secret_encrypted`.
 *
 * Returns null when the secret cannot be stored at all, which costs the caller MCP session-token
 * auth (the secret is unrecoverable and `findSessionApiKeyWithSecret` gives up).
 *
 * Under `TENANT_DATA_ENCRYPTION=no` the secret is stored as-is. That is the same bargain the rest
 * of the system already strikes in that mode -- emails, integration credentials and the search
 * index all sit in plaintext -- and it is what keeps the AI chat working when an operator opts
 * out. A DEK that is merely unreachable is a different situation and still yields null: writing a
 * secret in the clear because Vault happens to be down is not a downgrade anyone asked for.
 */
async function encryptSessionSecret(
  secret: string,
  tenantId: string | null
): Promise<string | null> {
  if (!tenantId) return null

  const kms = createKmsService()
  const mode = resolveEncryptionMode(kms)
  if (mode === 'disabled') return secret
  if (mode === 'unavailable') {
    logger.warn(
      'Tenant data encryption is enabled but no DEK is reachable; session secret not stored. '
        + 'MCP session-token auth will fail until the KMS recovers.',
      { tenantId },
    )
    return null
  }

  const dek = await kms.getTenantDek(tenantId)
  if (!dek) {
    // Try to create a DEK if one doesn't exist
    const created = await kms.createTenantDek(tenantId)
    if (!created) return null
    const encrypted = encryptWithAesGcm(secret, created.key)
    return encrypted.value
  }

  const encrypted = encryptWithAesGcm(secret, dek.key)
  return encrypted.value
}

/**
 * Recover a session API key secret written by {@link encryptSessionSecret}.
 * Returns null if it cannot be recovered.
 */
async function decryptSessionSecret(
  stored: string,
  tenantId: string | null
): Promise<string | null> {
  if (!tenantId || !stored) return null

  const kms = createKmsService()
  const mode = resolveEncryptionMode(kms)
  if (mode === 'disabled') {
    // Written in the clear by the branch above -- unless it predates the toggle being flipped, in
    // which case it is a sealed envelope no key can open and null is the honest answer.
    return looksLikeEncryptedPayload(stored) ? null : stored
  }
  if (mode === 'unavailable') {
    logger.warn('Tenant data encryption is enabled but no DEK is reachable; cannot recover session secret', { tenantId })
    return null
  }

  // Mirror of the `disabled` branch: a secret written in the clear while the toggle was off is
  // still recoverable after it is switched back on. Without this `decryptWithAesGcm` reads the
  // plaintext as a malformed envelope and returns null, so the flip would silently break every
  // live session rather than only the ones sealed under the old setting.
  if (!looksLikeEncryptedPayload(stored)) return stored

  const dek = await kms.getTenantDek(tenantId)
  if (!dek) return null

  return decryptWithAesGcm(stored, dek.key)
}

export type CreateApiKeyInput = {
  name: string
  description?: string | null
  tenantId?: string | null
  organizationId?: string | null
  roles?: string[]
  expiresAt?: Date | null
  createdBy?: string | null
  sessionUserId?: string | null
}

export type ApiKeyWithSecret = {
  record: ApiKey
  secret: string
}

export function generateApiKeySecret(): { secret: string; prefix: string } {
  const short = randomBytes(4).toString('hex')
  const body = randomBytes(24).toString('hex')
  const secret = `omk_${short}.${body}`
  const prefix = secret.slice(0, 12)
  return { secret, prefix }
}

export async function hashApiKey(secret: string): Promise<string> {
  return hash(secret, BCRYPT_COST)
}

export async function verifyApiKey(secret: string, keyHash: string): Promise<boolean> {
  return compare(secret, keyHash)
}

export async function createApiKey(
  em: EntityManager,
  input: CreateApiKeyInput,
  opts: {
    rbac?: RbacService
    authorizeRoles?: (roleIds: readonly string[]) => Promise<void> | void
  } = {},
): Promise<ApiKeyWithSecret> {
  const { secret, prefix } = generateApiKeySecret()
  const keyHash = await hashApiKey(secret)
  const roleIds = Array.from(new Set((input.roles ?? []).filter(Boolean))).sort((left, right) => left.localeCompare(right))
  let record!: ApiKey
  await withAtomicFlush(em, [async () => {
    await lockRoleWriterAuthorizationState(em, roleIds)
    await opts.authorizeRoles?.(roleIds)
    record = em.create(ApiKey, {
      name: input.name,
      description: input.description ?? null,
      tenantId: input.tenantId ?? null,
      organizationId: input.organizationId ?? null,
      keyHash,
      keyPrefix: prefix,
      rolesJson: roleIds,
      createdBy: input.createdBy ?? null,
      sessionUserId: input.sessionUserId ?? null,
      expiresAt: input.expiresAt ?? null,
      createdAt: new Date(),
    })
    em.persist(record)
  }], { transaction: true, label: 'api_keys.create' })
  if (opts.rbac) {
    await opts.rbac.invalidateUserCache(`api_key:${record.id}`)
  }
  return { record, secret }
}

export async function deleteApiKey(
  em: EntityManager,
  id: string,
  opts: { rbac?: RbacService; authorize?: (record: ApiKey) => Promise<void> | void } = {},
): Promise<boolean> {
  let deletedId: string | null = null
  await withAtomicFlush(em, [async () => {
    const records = await lockAuthorizationApiKeyRows(em, [id])
    const record = records.find((candidate) => String(candidate.id) === id)
    if (!record || record.deletedAt) return
    await opts.authorize?.(record)
    record.deletedAt = new Date()
    await em.persist(record).flush()
    deletedId = String(record.id)
  }], { transaction: true, label: 'api_keys.delete' })
  if (!deletedId) return false
  getSharedApiKeyAuthCache().invalidateByKeyId(deletedId)
  if (opts.rbac) {
    await opts.rbac.invalidateUserCache(`api_key:${deletedId}`)
  }
  return true
}

export async function findApiKeyBySecret(em: EntityManager, secret: string): Promise<ApiKey | null> {
  if (!secret) return null
  // Extract prefix from the secret for fast candidate lookup
  const prefix = secret.slice(0, 12)
  // Find candidates by prefix (fast index lookup). Invariant: the unique keyPrefix
  // constraint plus the deletedAt: null filter keep this to at most one live row, so
  // the bcrypt loop below stays bounded. Do not widen the prefix space or relax either
  // filter without re-evaluating that cost (see #3812).
  const candidates = await em.find(ApiKey, { keyPrefix: prefix, deletedAt: null })
  // Verify each candidate with bcrypt until we find a match
  for (const candidate of candidates) {
    if (candidate.expiresAt && candidate.expiresAt.getTime() < Date.now()) continue
    const isValid = await verifyApiKey(secret, candidate.keyHash)
    if (isValid) return candidate
  }
  return null
}

// =============================================================================
// Session-scoped API Keys (for AI Chat ephemeral authorization)
// =============================================================================

export type CreateSessionApiKeyInput = {
  sessionToken: string
  userId: string
  userRoles: string[]
  tenantId?: string | null
  organizationId?: string | null
  ttlMinutes?: number
}

/**
 * Generate a unique session token for ephemeral API keys.
 * Format: sess_{32 hex chars}
 */
export function generateSessionToken(): string {
  return `sess_${randomBytes(16).toString('hex')}`
}

/**
 * Hash a session token for storage/lookup (#2254). The session token is a bearer credential —
 * it unlocks the decrypted API key secret and the user's ACL on the MCP server — so, mirroring
 * `customer_accounts`' `hashToken`, only its hash is ever persisted. 128 bits of entropy from
 * `generateSessionToken` is sufficient for a plain SHA-256 (no bcrypt cost needed, and a slow
 * hash would just add latency to every MCP tool call that resolves a session).
 */
export function hashSessionToken(sessionToken: string): string {
  return createHash('sha256').update(sessionToken).digest('hex')
}

/**
 * Create an ephemeral API key scoped to a chat session.
 * The key inherits the user's roles and expires after ttlMinutes (default 30).
 * The API key secret is encrypted and stored so it can be recovered for API calls.
 */
export async function createSessionApiKey(
  em: EntityManager,
  input: CreateSessionApiKeyInput
): Promise<{ keyId: string; secret: string; sessionToken: string }> {
  const { secret, prefix } = generateApiKeySecret()
  const ttl = input.ttlMinutes ?? 30
  const expiresAt = new Date(Date.now() + ttl * 60 * 1000)
  const keyHash = await hashApiKey(secret)

  // Encrypt the secret for later retrieval (used by MCP server for API calls)
  const encryptedSecret = await encryptSessionSecret(secret, input.tenantId ?? null)

  // Hash before storage (#2254) — the row (and its `name` column, previously embedding the raw
  // token for operator visibility) must never carry the live bearer credential in the clear.
  const sessionTokenHash = hashSessionToken(input.sessionToken)

  const roleIds = Array.from(new Set(input.userRoles.filter(Boolean))).sort((left, right) => left.localeCompare(right))
  let record!: ApiKey
  await withAtomicFlush(em, [async () => {
    await lockRoleWriterAuthorizationState(em, roleIds)
    record = em.create(ApiKey, {
      name: `__session_${sessionTokenHash.slice(0, 12)}__`,
      description: 'Ephemeral session API key for AI chat',
      tenantId: input.tenantId ?? null,
      organizationId: input.organizationId ?? null,
      keyHash,
      keyPrefix: prefix,
      rolesJson: roleIds,
      createdBy: input.userId,
      sessionTokenHash,
      sessionUserId: input.userId,
      sessionSecretEncrypted: encryptedSecret,
      expiresAt,
      createdAt: new Date(),
    })
    em.persist(record)
  }], { transaction: true, label: 'api_keys.session.create' })

  return {
    keyId: record.id,
    secret,
    sessionToken: input.sessionToken,
  }
}

/**
 * Find an API key by its session token.
 * Returns null if not found, expired, or deleted.
 */
export async function findApiKeyBySessionToken(
  em: EntityManager,
  sessionToken: string
): Promise<ApiKey | null> {
  if (!sessionToken) return null

  // Looked up by hash, never by the raw token (#2254).
  const sessionTokenHash = hashSessionToken(sessionToken)
  let record = await em.findOne(ApiKey, { sessionTokenHash, deletedAt: null })

  if (!record) {
    // Version-skew fallback (#7304): during a rolling deploy/rollback window the app and the
    // separate MCP process can briefly run different code versions. A row minted by
    // pre-#2254 code in that window carries only the plaintext token (sessionTokenHash is
    // still null) — fall back to it so the session still resolves instead of answering a
    // false SESSION_EXPIRED, then self-heal the row onto the hash immediately so this is the
    // only lookup that ever sees the plaintext, and the window closes as soon as each
    // outstanding legacy row is touched once.
    const legacyRecord = await em.findOne(ApiKey, { sessionToken, deletedAt: null })
    if (legacyRecord) {
      legacyRecord.sessionTokenHash = sessionTokenHash
      legacyRecord.sessionToken = null
      await em.persist(legacyRecord).flush()
      record = legacyRecord
    }
  }

  if (!record) return null
  if (record.expiresAt && record.expiresAt.getTime() < Date.now()) return null

  return record
}

/**
 * Bind an OpenCode session id to the api_key row that owns this chat session.
 *
 * Called by the chat dispatcher the first time we see the `done` event for a
 * freshly minted session token. From that point on,
 * `findApiKeyByOpencodeSessionId(em, opencodeSessionId)` returns the same row,
 * which the ai-assistant runtime uses to assert ownership on every resume.
 *
 * Throws when the session token has been deleted/expired, and when the api_key
 * row is already bound to a DIFFERENT OpenCode session (defensive: this should
 * never happen in practice because each chat mints a new session token, but we
 * fail closed instead of silently overwriting).
 *
 * Idempotent when the row is already bound to the same OpenCode session id.
 */
export async function bindOpencodeSessionToApiKey(
  em: EntityManager,
  sessionToken: string,
  opencodeSessionId: string
): Promise<void> {
  if (!sessionToken) throw new Error('Session token not found or expired')
  if (!opencodeSessionId) throw new Error('OpenCode session id is required')

  const row = await findApiKeyBySessionToken(em, sessionToken)
  if (!row) throw new Error('Session token not found or expired')

  if (row.opencodeSessionId === opencodeSessionId) return
  if (row.opencodeSessionId && row.opencodeSessionId !== opencodeSessionId) {
    throw new Error('Session token already bound to a different OpenCode session')
  }

  row.opencodeSessionId = opencodeSessionId
  await em.persist(row).flush()
}

/**
 * Find an api_key row by its bound OpenCode session id.
 *
 * Returns null if no active row matches, or if the matched row is expired
 * (same contract as `findApiKeyBySessionToken`). Uses
 * `findOneWithDecryption` so encrypted-at-rest fields on the row are decrypted
 * before the ai-assistant runtime inspects `sessionUserId` / `tenantId` /
 * `organizationId` for the ownership check.
 */
export async function findApiKeyByOpencodeSessionId(
  em: EntityManager,
  opencodeSessionId: string
): Promise<ApiKey | null> {
  if (!opencodeSessionId) return null

  const record = await findOneWithDecryption(
    em,
    ApiKey,
    { opencodeSessionId, deletedAt: null } as any,
  )

  if (!record) return null
  if (record.expiresAt && record.expiresAt.getTime() < Date.now()) return null

  return record
}

/**
 * Find a session API key with its decrypted secret.
 * Returns null if the key, its live owner/scope, or its secret is unavailable.
 * This is used by the MCP server to recover the API key secret for making
 * authenticated API calls on behalf of the user.
 */
export async function findSessionApiKeyWithSecret(
  em: EntityManager,
  sessionToken: string
): Promise<{ key: ApiKey; secret: string } | null> {
  const record = await findApiKeyBySessionToken(em, sessionToken)
  if (!record) return null

  // If no encrypted secret stored, cannot recover
  if (!record.sessionSecretEncrypted) {
    logger.warn('Session key has no encrypted secret', { apiKeyId: record.id })
    return null
  }

  const ownerId = record.sessionUserId?.trim()
  const tenantId = record.tenantId ?? null
  if (!ownerId || !tenantId) return null
  const scope = { tenantId, organizationId: record.organizationId ?? null }
  const owner = await findOneWithDecryption(em, User, {
    id: ownerId,
    tenantId,
    organizationId: scope.organizationId,
    isConfirmed: true,
    deletedAt: null,
  }, { refresh: true }, scope)
  if (!owner) return null
  const tenant = await findOneWithDecryption(em, Tenant, {
    id: tenantId,
    isActive: true,
    deletedAt: null,
  }, { refresh: true }, scope)
<<<<<<< HEAD
  if (!tenant) return null
=======
  if (!tenant) return false
  return isSessionOwnerEligibleByCheckers(em, {
    userId: ownerId,
    tenantId,
    organizationId: scope.organizationId,
  })
}

/**
 * `key-unavailable`: the tenant key needed to open the stored secret is not reachable, so retrying
 * later can work. `secret-missing`: the key carries no stored secret and the tenant key is still not
 * reachable; this session cannot recover and a new one is needed once encryption is back.
 */
export type SessionApiKeyUnavailableReason = 'key-unavailable' | 'secret-missing'

export type SessionApiKeyLookup =
  | { status: 'ok'; key: ApiKey; secret: string }
  | { status: 'rejected' }
  | { status: 'unavailable'; reason: SessionApiKeyUnavailableReason }

/**
 * The KMS a session-secret read uses: `kms` (or the process KMS) that also counts the current key the
 * process holds in the encryption service's process-wide key maps, which can outlive the KMS key
 * cache (for example a caller-supplied `kms`, or a key cached before the KMS was rebuilt).
 */
function sessionSecretReadKms(em: EntityManager, options: SessionSecretOptions, kms?: KmsService): KmsService {
  const source = options.encryptionService?.getHeldCurrentDek
    ? options.encryptionService
    : resolveTenantEncryptionService(em)
  return withHeldCurrentDek(kms ?? createKmsService(), source)
}

function shouldRetryWithDefaultKms(options: SessionSecretOptions): boolean {
  return Boolean(options.kms && options.retryWithFreshKms && createKmsService() !== options.kms)
}

async function lookupWithoutStoredSecret(
  em: EntityManager,
  record: ApiKey,
  options: SessionSecretOptions,
): Promise<SessionApiKeyLookup> {
  const tenantId = record.tenantId ?? null
  if (!tenantId) return { status: 'rejected' }
  let unavailable = await isSessionSecretKeyUnavailable(tenantId, sessionSecretReadKms(em, options, options.kms))
  if (unavailable && shouldRetryWithDefaultKms(options)) {
    unavailable = await isSessionSecretKeyUnavailable(tenantId, sessionSecretReadKms(em, options))
  }
  if (!unavailable) return { status: 'rejected' }
  try {
    if (!await isSessionOwnerEligible(em, record)) return { status: 'rejected' }
  } catch (err) {
    logger.warn('Cannot check the owner of a session key without a stored secret', { apiKeyId: record.id, err })
    reportTelemetryError(err, { module: 'api_keys', code: 'api_keys.session_owner_check_failed', attributes: { tenantId } })
    if (!isKmsUnavailableError(err)) return { status: 'rejected' }
  }
  return { status: 'unavailable', reason: 'secret-missing' }
}

/**
 * Find a session API key with its decrypted secret, saying why when there is none to return.
 * `rejected` means the key, its live owner/scope, or its secret is not valid; `unavailable` means
 * tenant encryption could not be used. Neither grants access.
 */
export async function lookupSessionApiKeyWithSecret(
  em: EntityManager,
  sessionToken: string,
  options: SessionSecretOptions = {},
): Promise<SessionApiKeyLookup> {
  return resolveSessionApiKeySecret(em, sessionToken, options, true)
}

async function resolveSessionApiKeySecret(
  em: EntityManager,
  sessionToken: string,
  options: SessionSecretOptions,
  diagnoseMissingSecret: boolean,
): Promise<SessionApiKeyLookup> {
  const record = await findApiKeyBySessionToken(em, sessionToken)
  if (!record) return { status: 'rejected' }

  // If no encrypted secret stored, cannot recover
  const storedSecret = record.sessionSecretEncrypted
  if (!storedSecret) {
    logger.warn('Session key has no encrypted secret', { apiKeyId: record.id })
    return diagnoseMissingSecret ? lookupWithoutStoredSecret(em, record, options) : { status: 'rejected' }
  }

  const tenantId = record.tenantId ?? null
  if (!tenantId || !await isSessionOwnerEligible(em, record)) return { status: 'rejected' }
>>>>>>> 78ef1aba6c (fix(sso): revoke session-bound API keys on SCIM deactivation (#14412))

  // Decrypt the secret
  const secret = await decryptSessionSecret(record.sessionSecretEncrypted, tenantId)
  if (!secret) {
    logger.warn('Failed to decrypt session secret', { apiKeyId: record.id })
    return null
  }

  return { key: record, secret }
}

/**
 * Delete an ephemeral API key by its session token.
 */
export async function deleteSessionApiKey(
  em: EntityManager,
  sessionToken: string
): Promise<void> {
  // Looked up and re-checked by hash, never by the raw token (#2254). Deliberately does not
  // call findApiKeyBySessionToken: that helper also drops already-expired rows, but deleting
  // an expired-but-not-yet-cleaned-up row must still work here.
  const sessionTokenHash = hashSessionToken(sessionToken)
  let candidate = await em.findOne(ApiKey, { sessionTokenHash, deletedAt: null })
  if (!candidate) {
    // Version-skew fallback (#7304): see findApiKeyBySessionToken for the full rationale — a
    // row minted by pre-#2254 code during a deploy window is plaintext-only until touched.
    const legacyCandidate = await em.findOne(ApiKey, { sessionToken, deletedAt: null })
    if (legacyCandidate) {
      legacyCandidate.sessionTokenHash = sessionTokenHash
      legacyCandidate.sessionToken = null
      await em.persist(legacyCandidate).flush()
      candidate = legacyCandidate
    }
  }
  if (!candidate) return
  let deletedId: string | null = null
  await withAtomicFlush(em, [async () => {
    const records = await lockAuthorizationApiKeyRows(em, [String(candidate.id)])
    const record = records.find((entry) => (
      String(entry.id) === String(candidate.id)
      && entry.sessionTokenHash === sessionTokenHash
      && !entry.deletedAt
    ))
    if (!record) return
    record.deletedAt = new Date()
    await em.persist(record).flush()
    deletedId = String(record.id)
  }], { transaction: true, label: 'api_keys.session.delete' })
  if (deletedId) getSharedApiKeyAuthCache().invalidateByKeyId(deletedId)
}

/**
 * Execute a function with a one-time API key
 *
 * Creates a temporary API key, executes the function, and deletes the key.
 * Perfect for workflow activities that need authenticated access without
 * storing long-lived credentials.
 *
 * @param em - Entity manager
 * @param input - API key configuration
 * @param fn - Function to execute with the API key secret
 * @returns Result of the function
 */
const ONETIME_KEY_MAX_TTL_MS = 5 * 60 * 1000

export async function withOnetimeApiKey<T>(
  em: EntityManager,
  input: CreateApiKeyInput,
  fn: (secret: string) => Promise<T>
): Promise<T> {
  const maxExpiresAt = new Date(Date.now() + ONETIME_KEY_MAX_TTL_MS)
  const safeExpiresAt = input.expiresAt && input.expiresAt < maxExpiresAt
    ? input.expiresAt
    : maxExpiresAt

  const { record, secret } = await createApiKey(em, {
    ...input,
    name: input.name || '__onetime__',
    description: input.description || 'One-time API key',
    expiresAt: safeExpiresAt,
  })

  try {
    const result = await fn(secret)
    return result
  } finally {
    try {
      await deleteApiKey(em, String(record.id))
    } catch (error) {
      logger.error('Failed to soft-delete one-time API key', { err: error })
    }
  }
}

/**
 * Cross-module Storage Provider Service (`storageProviderService`) and ScopedStorageClient.
 *
 * Allows any module in Open Mercato (built-in or custom) to store, stream, read,
 * list, delete, sign, and generate public/private links across any registered
 * storage provider without importing `attachments` internals or cloud SDKs.
 *
 * Zero imports from `@open-mercato/core`, `@open-mercato/enterprise`, or any private package.
 */
import crypto from 'node:crypto'
import type { Readable } from 'node:stream'
import {
  StorageDriverError,
  findForbiddenStorageConfigSecretKeys,
  isStorageDriverError,
  type StorageCapabilities,
  type StorageDriverErrorCode,
  type StorageDriverInstance,
} from './storage-driver'
import {
  getDefaultStorageProviderKey,
  getStorageProviderCatalog,
  getStorageProviderCatalogEntry,
  resolveStorageProvider,
  type StorageProviderCatalogEntry,
} from './storage-host'

export type { StorageProviderCatalogEntry } from './storage-host'

export const STORAGE_PROVIDER_SERVICE_DI_KEY = 'storageProviderService' as const

export const STORAGE_NAMESPACE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const STORAGE_PUBLIC_URL_SECRET_ENV = 'STORAGE_PUBLIC_URL_SECRET' as const

export interface StorageScope {
  readonly tenantId: string
  readonly organizationId: string
}

export type StorageObjectVisibility = 'private' | 'public'

export interface StoredObjectResult {
  readonly providerKey: string
  readonly providerId: string
  readonly key: string
  readonly namespace: string
  readonly fileName: string
  readonly size: number
  readonly contentType?: string
  readonly visibility: StorageObjectVisibility
  /** Authenticated app download URL (`/api/storage-providers/<provider>/objects/download?key=...`) */
  readonly downloadUrl: string
  /** Populated ONLY when `visibility === 'public'` (`/api/storage-providers/public/<token>/<slug>` or configured CDN URL) */
  readonly publicUrl?: string
  readonly driverMeta?: Record<string, unknown> | null
}

export interface StoragePublicUrlResult {
  readonly url: string
  readonly mode: 'app' | 'cdn'
  readonly expiresAt?: Date
}

export interface StorageListResult {
  readonly files: ReadonlyArray<{ readonly key: string; readonly size: number; readonly lastModified: Date }>
  readonly truncated: boolean
  readonly nextContinuationToken?: string
}

export interface ScopedStorageClient {
  readonly providerKey: string
  readonly providerId: string
  readonly capabilities: StorageCapabilities
  putObject(input: {
    namespace: string
    fileName: string
    buffer: Buffer
    contentType?: string
    /** Default `'private'`. Set `'public'` to store under the `public/` prefix and return a shareable `publicUrl`. */
    visibility?: StorageObjectVisibility
    key?: string
    /** Default true for tenant-scoped writes when quotaService is wired; set false only for system/exempt jobs */
    enforceQuota?: boolean
  }): Promise<StoredObjectResult>
  putStream(input: {
    namespace: string
    fileName: string
    stream: Readable
    contentType?: string
    sizeHintBytes?: number
    /** Default `'private'`. Set `'public'` to store under the `public/` prefix and return a shareable `publicUrl`. */
    visibility?: StorageObjectVisibility
    key?: string
    enforceQuota?: boolean
  }): Promise<StoredObjectResult>
  getObject(input: { namespace?: string; key: string }): Promise<{ buffer: Buffer; contentType?: string }>
  getStream(input: { namespace?: string; key: string }): Promise<Readable>
  toLocalPath(input: { namespace?: string; key: string }): Promise<{ filePath: string; cleanup: () => Promise<void> }>
  deleteObject(input: { namespace?: string; key: string }): Promise<void>
  deletePendingUpload(input: { namespace?: string; key: string }): Promise<void>
  listObjects(input: {
    namespace: string
    prefix?: string
    maxKeys?: number
    continuationToken?: string
  }): Promise<StorageListResult>
  getPublicUrl(input: {
    key: string
    fileName?: string
    expiresInSeconds?: number
    mode?: 'app' | 'cdn'
  }): StoragePublicUrlResult
  getSignedUrl(input: {
    namespace?: string
    key: string
    operation: 'upload' | 'download'
    expiresInSeconds?: number
    contentType?: string
    contentLength?: number
    createOnly?: boolean
  }): Promise<{ url: string; expiresAt: Date }>
  probe(signal?: AbortSignal): Promise<{ ok: boolean; code?: StorageDriverErrorCode; detail?: string }>
}

export interface StorageProviderService {
  listProviders(): StorageProviderCatalogEntry[]
  getProvider(providerKeyOrId: string): StorageProviderCatalogEntry | null
  getDefaultProviderKey(): string
  forDefault(options: {
    scope: StorageScope
    config?: Readonly<Record<string, unknown>>
    namespace?: string
    isSuperAdmin?: boolean
  }): Promise<ScopedStorageClient>
  forProvider(
    providerKeyOrId: string,
    options: {
      scope: StorageScope
      config?: Readonly<Record<string, unknown>>
      namespace?: string
      isSuperAdmin?: boolean
    },
  ): Promise<ScopedStorageClient>
  forPartition(partitionCode: string, scope: StorageScope): Promise<ScopedStorageClient>
  forObject(
    ref: { providerKey: string; key: string; partitionCode?: string },
    scope: StorageScope,
  ): Promise<ScopedStorageClient>
}

export interface StorageQuotaHooks {
  reserve(input: {
    scope: StorageScope
    bytes: number
    providerKey: string
    storagePath: string
    partitionCode?: string
  }): Promise<{ reservationId: string } | null>
  finalize(input: { reservationId: string; scope: StorageScope; actualBytes?: number }): Promise<void>
  release(input: { reservationId: string; scope: StorageScope }): Promise<void>
  scheduleRecovery?(input: { reservationId: string; scope: StorageScope }): Promise<void>
}

export type StoragePartitionResolver = (
  partitionCode: string,
  scope: StorageScope,
) => Promise<StorageDriverInstance>

export interface CreateStorageProviderServiceOptions {
  readonly env?: Record<string, string | undefined>
  readonly quota?: StorageQuotaHooks
  readonly resolvePartitionDriver?: StoragePartitionResolver
}

export function validateStorageScope(scope: unknown): StorageScope {
  if (!scope || typeof scope !== 'object') {
    throw new StorageDriverError('scope_violation', 'Storage operation requires both tenantId and organizationId.')
  }
  const rec = scope as Record<string, unknown>
  const tenantId = typeof rec.tenantId === 'string' ? rec.tenantId.trim() : ''
  const organizationId = typeof rec.organizationId === 'string' ? rec.organizationId.trim() : ''
  if (!tenantId || !organizationId) {
    throw new StorageDriverError(
      'scope_violation',
      'Storage operation requires non-empty tenantId and organizationId (partial scope is rejected).',
    )
  }
  if (
    tenantId.includes('/') ||
    tenantId.includes('\\') ||
    tenantId.includes('..') ||
    organizationId.includes('/') ||
    organizationId.includes('\\') ||
    organizationId.includes('..')
  ) {
    throw new StorageDriverError('scope_violation', 'Invalid characters in storage scope identifiers.')
  }
  return { tenantId, organizationId }
}

export function validateStorageNamespace(namespace: unknown): string {
  const trimmed = typeof namespace === 'string' ? namespace.trim() : ''
  if (!STORAGE_NAMESPACE_PATTERN.test(trimmed) || trimmed === 'public' || trimmed.includes('..')) {
    throw new StorageDriverError(
      'invalid_config',
      `Invalid storage namespace "${trimmed}". Expected lowercase alphanumeric segment (1-64 chars).`,
    )
  }
  return trimmed
}

function trimLeadingAndTrailingSlashes(value: string): string {
  let start = 0
  let end = value.length
  while (start < end && value.charCodeAt(start) === 47) start += 1
  while (end > start && value.charCodeAt(end - 1) === 47) end -= 1
  return start === 0 && end === value.length ? value : value.slice(start, end)
}

function trimTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1
  return end === value.length ? value : value.slice(0, end)
}

function extractBaseFileName(raw: string): string {
  const lastSlash = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\'))
  return lastSlash >= 0 ? raw.slice(lastSlash + 1) : raw
}

export function sanitizeStorageFileName(fileName: string): string {
  const base = extractBaseFileName(fileName || 'file')
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '')
  return cleaned.length > 0 ? cleaned.slice(0, 180) : 'file'
}

export function normalizeStoragePathPrefix(pathPrefix?: unknown): string {
  if (typeof pathPrefix !== 'string') return ''
  const trimmed = trimLeadingAndTrailingSlashes(pathPrefix.trim())
  if (!trimmed) return ''
  if (trimmed.includes('..') || trimmed.includes('\\') || /[\u0000-\u001f]/.test(trimmed)) {
    throw new StorageDriverError('path_traversal', 'Invalid storage pathPrefix.')
  }
  return `${trimmed}/`
}

export function buildScopedStorageKey(input: {
  readonly pathPrefix?: string
  readonly namespace: string
  readonly visibility: StorageObjectVisibility
  readonly scope: StorageScope
  readonly fileName: string
}): string {
  const scope = validateStorageScope(input.scope)
  const namespace = validateStorageNamespace(input.namespace)
  const prefix = normalizeStoragePathPrefix(input.pathPrefix)
  const safeName = sanitizeStorageFileName(input.fileName)
  const uniqueSuffix = crypto.randomUUID().replace(/-/g, '').slice(0, 12)
  const storedName = `${Date.now()}_${uniqueSuffix}_${safeName}`
  const visibilityPrefix = input.visibility === 'public' ? 'public/' : ''
  return `${prefix}${visibilityPrefix}${namespace}/org_${scope.organizationId}/tenant_${scope.tenantId}/${storedName}`
}

function assertSafeStorageKeyFormat(key: string): string {
  const normalized = key.trim().replace(/\\/g, '/')
  if (
    !normalized ||
    normalized.startsWith('/') ||
    normalized.endsWith('/') ||
    normalized.includes('//') ||
    /[\u0000-\u001f]/.test(normalized)
  ) {
    throw new StorageDriverError('path_traversal', 'Invalid storage object key.')
  }
  const segments = normalized.split('/')
  if (segments.some((seg) => seg === '.' || seg === '..' || seg.length === 0)) {
    throw new StorageDriverError('path_traversal', 'Storage object key contains disallowed traversal segment.')
  }
  return normalized
}

export function assertKeyInStorageScope(
  key: string,
  scope: StorageScope,
  options: { readonly namespace?: string; readonly requirePublic?: boolean } = {},
): string {
  const validScope = validateStorageScope(scope)
  const normalized = assertSafeStorageKeyFormat(key)
  const segments = normalized.split('/')
  const expectedOrg = `org_${validScope.organizationId}`
  const expectedTenant = `tenant_${validScope.tenantId}`

  let matchedScopeIndex = -1
  for (let i = 0; i < segments.length - 2; i += 1) {
    if (segments[i] === expectedOrg && segments[i + 1] === expectedTenant) {
      matchedScopeIndex = i
      break
    }
  }
  if (matchedScopeIndex < 0) {
    throw new StorageDriverError(
      'scope_violation',
      'Storage object key is outside the caller tenant/organization scope.',
    )
  }

  // Reject any other org_*/tenant_* segments elsewhere in the key
  for (let i = 0; i < segments.length; i += 1) {
    if (i === matchedScopeIndex || i === matchedScopeIndex + 1) continue
    if (segments[i].startsWith('org_') || segments[i].startsWith('tenant_')) {
      throw new StorageDriverError(
        'scope_violation',
        'Storage object key contains conflicting tenant/organization segments.',
      )
    }
  }

  if (options.namespace) {
    const ns = validateStorageNamespace(options.namespace)
    if (matchedScopeIndex === 0 || segments[matchedScopeIndex - 1] !== ns) {
      throw new StorageDriverError(
        'scope_violation',
        'Storage object key does not belong to the specified namespace.',
      )
    }
  }

  if (options.requirePublic && !isPublicStorageKey(normalized)) {
    throw new StorageDriverError(
      'scope_violation',
      'Public URLs can only be issued for objects uploaded with visibility: "public".',
    )
  }

  return normalized
}

export function isPublicStorageKey(key: string): boolean {
  let normalized: string
  try {
    normalized = assertSafeStorageKeyFormat(key)
  } catch {
    return false
  }
  const segments = normalized.split('/')
  const orgIdx = segments.findIndex((seg) => seg.startsWith('org_'))
  if (orgIdx < 2) return false
  // Format: [...pathPrefix, 'public', namespace, 'org_<orgId>', 'tenant_<tenantId>', filename]
  return segments[orgIdx - 2] === 'public'
}

export interface StoragePublicTokenPayload {
  readonly v: 1
  readonly p: string
  readonly k: string
  readonly t: string
  readonly o: string
  readonly c?: string
  readonly n?: string
  readonly exp?: number
}

export function resolvePublicUrlSecret(
  env: Record<string, string | undefined> = process.env,
): Buffer {
  const dedicated = env[STORAGE_PUBLIC_URL_SECRET_ENV]?.trim()
  if (dedicated && dedicated.length >= 16) {
    return Buffer.from(dedicated, 'utf8')
  }
  const fallbackSecret =
    env.JWT_SECRET?.trim() ||
    env.AUTH_SECRET?.trim() ||
    env.NEXTAUTH_SECRET?.trim()
  if (fallbackSecret && fallbackSecret.length >= 16) {
    const derived = crypto.hkdfSync(
      'sha256',
      Buffer.from(fallbackSecret, 'utf8'),
      Buffer.from('open-mercato-storage-public-url-v1', 'utf8'),
      Buffer.from('storage-public-capability-hmac', 'utf8'),
      32,
    )
    return Buffer.from(derived)
  }
  throw new StorageDriverError(
    'invalid_settings',
    `Public storage URL signing requires ${STORAGE_PUBLIC_URL_SECRET_ENV} (or JWT_SECRET/AUTH_SECRET) to be configured.`,
    { missing: [STORAGE_PUBLIC_URL_SECRET_ENV] },
  )
}

export function signStoragePublicToken(
  payload: Omit<StoragePublicTokenPayload, 'v'>,
  env: Record<string, string | undefined> = process.env,
): string {
  if (!isPublicStorageKey(payload.k)) {
    throw new StorageDriverError(
      'scope_violation',
      'Cannot sign a public storage token for a private object key.',
    )
  }
  const secret = resolvePublicUrlSecret(env)
  const fullPayload: StoragePublicTokenPayload = {
    v: 1,
    p: payload.p,
    k: payload.k,
    t: payload.t,
    o: payload.o,
    ...(payload.c ? { c: payload.c } : {}),
    ...(payload.n ? { n: payload.n } : {}),
    ...(typeof payload.exp === 'number' ? { exp: payload.exp } : {}),
  }
  const encodedPayload = Buffer.from(JSON.stringify(fullPayload), 'utf8').toString('base64url')
  const signature = crypto.createHmac('sha256', secret).update(encodedPayload).digest('base64url')
  return `${encodedPayload}.${signature}`
}

export type VerifyStoragePublicTokenResult =
  | { readonly ok: true; readonly payload: StoragePublicTokenPayload }
  | { readonly ok: false; readonly reason: 'invalid' | 'expired' | 'private_key' | 'secret_missing' }

export function verifyStoragePublicToken(
  token: string,
  env: Record<string, string | undefined> = process.env,
  nowMs = Date.now(),
): VerifyStoragePublicTokenResult {
  if (!token || typeof token !== 'string') {
    return { ok: false, reason: 'invalid' }
  }
  const dotIdx = token.indexOf('.')
  if (dotIdx <= 0 || dotIdx !== token.lastIndexOf('.')) {
    return { ok: false, reason: 'invalid' }
  }
  const encodedPayload = token.slice(0, dotIdx)
  const providedSig = token.slice(dotIdx + 1)
  if (!encodedPayload || !providedSig) {
    return { ok: false, reason: 'invalid' }
  }

  let secret: Buffer
  try {
    secret = resolvePublicUrlSecret(env)
  } catch {
    return { ok: false, reason: 'secret_missing' }
  }

  const expectedSigBuf = crypto.createHmac('sha256', secret).update(encodedPayload).digest()
  let providedSigBuf: Buffer
  try {
    providedSigBuf = Buffer.from(providedSig, 'base64url')
  } catch {
    return { ok: false, reason: 'invalid' }
  }
  if (providedSigBuf.length !== expectedSigBuf.length || !crypto.timingSafeEqual(providedSigBuf, expectedSigBuf)) {
    return { ok: false, reason: 'invalid' }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'))
  } catch {
    return { ok: false, reason: 'invalid' }
  }

  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, reason: 'invalid' }
  }
  const rec = parsed as Record<string, unknown>
  if (
    rec.v !== 1 ||
    typeof rec.p !== 'string' ||
    !rec.p.trim() ||
    typeof rec.k !== 'string' ||
    !rec.k.trim() ||
    typeof rec.t !== 'string' ||
    !rec.t.trim() ||
    typeof rec.o !== 'string' ||
    !rec.o.trim()
  ) {
    return { ok: false, reason: 'invalid' }
  }

  if (typeof rec.exp === 'number' && Number.isFinite(rec.exp)) {
    if (Math.floor(nowMs / 1000) > rec.exp) {
      return { ok: false, reason: 'expired' }
    }
  }

  if (!isPublicStorageKey(rec.k)) {
    return { ok: false, reason: 'private_key' }
  }

  try {
    assertKeyInStorageScope(rec.k, { tenantId: rec.t, organizationId: rec.o }, { requirePublic: true })
  } catch {
    return { ok: false, reason: 'private_key' }
  }

  return {
    ok: true,
    payload: {
      v: 1,
      p: rec.p,
      k: rec.k,
      t: rec.t,
      o: rec.o,
      ...(typeof rec.c === 'string' && rec.c ? { c: rec.c } : {}),
      ...(typeof rec.n === 'string' && rec.n ? { n: rec.n } : {}),
      ...(typeof rec.exp === 'number' ? { exp: rec.exp } : {}),
    },
  }
}

const PUBLIC_BASE_URL_ALIASES: Record<string, readonly string[]> = {
  'cloudflare-r2': ['R2', 'CLOUDFLARE_R2'],
  gcs: ['GCS'],
  'azure-blob': ['AZURE', 'AZURE_BLOB'],
  s3: ['S3'],
  local: ['LOCAL'],
}

export function resolveProviderPublicBaseUrl(
  providerKey: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const normalizedToken = providerKey.toUpperCase().replace(/[^A-Z0-9]+/g, '_')
  const tokens = new Set<string>([normalizedToken, ...(PUBLIC_BASE_URL_ALIASES[providerKey] ?? [])])
  for (const token of tokens) {
    const value = env[`OM_STORAGE_${token}_PUBLIC_BASE_URL`]?.trim()
    if (value) {
      return trimTrailingSlashes(value)
    }
  }
  return null
}

function buildDownloadUrl(providerKey: string, key: string): string {
  return `/api/storage-providers/${encodeURIComponent(providerKey)}/objects/download?key=${encodeURIComponent(key)}`
}

function buildPublicUrlForKey(input: {
  readonly providerKey: string
  readonly key: string
  readonly scope: StorageScope
  readonly fileName?: string
  readonly contentType?: string
  readonly expiresInSeconds?: number
  readonly mode?: 'app' | 'cdn'
  readonly env: Record<string, string | undefined>
}): StoragePublicUrlResult {
  const normalizedKey = assertKeyInStorageScope(input.key, input.scope, { requirePublic: true })
  const requestedMode = input.mode ?? 'app'

  if (requestedMode === 'cdn') {
    const baseUrl = resolveProviderPublicBaseUrl(input.providerKey, input.env)
    if (baseUrl) {
      const encodedPath = normalizedKey
        .split('/')
        .map((segment) => encodeURIComponent(segment))
        .join('/')
      return {
        url: `${baseUrl}/${encodedPath}`,
        mode: 'cdn',
      }
    }
  }

  let exp: number | undefined
  let expiresAt: Date | undefined
  if (typeof input.expiresInSeconds === 'number' && Number.isFinite(input.expiresInSeconds) && input.expiresInSeconds > 0) {
    const clamped = Math.max(60, Math.min(31_536_000, Math.floor(input.expiresInSeconds)))
    exp = Math.floor(Date.now() / 1000) + clamped
    expiresAt = new Date(exp * 1000)
  }

  const slug = sanitizeStorageFileName(input.fileName ?? normalizedKey.split('/').pop() ?? 'file')
  const token = signStoragePublicToken(
    {
      p: input.providerKey,
      k: normalizedKey,
      t: input.scope.tenantId,
      o: input.scope.organizationId,
      c: input.contentType,
      n: slug,
      exp,
    },
    input.env,
  )

  return {
    url: `/api/storage-providers/public/${token}/${encodeURIComponent(slug)}`,
    mode: 'app',
    ...(expiresAt ? { expiresAt } : {}),
  }
}

async function readStreamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

function createScopedStorageClient(input: {
  readonly driver: StorageDriverInstance
  readonly scope: StorageScope
  readonly defaultNamespace?: string
  readonly partitionCode?: string
  readonly pathPrefix?: string
  readonly env: Record<string, string | undefined>
  readonly quota?: StorageQuotaHooks
}): ScopedStorageClient {
  const scope = validateStorageScope(input.scope)
  const { driver, env, quota } = input
  const pathPrefix = normalizeStoragePathPrefix(input.pathPrefix)

  const extractNamespaceFromKey = (normalizedKey: string): string | undefined => {
    const segments = normalizedKey.split('/')
    const expectedOrg = `org_${scope.organizationId}`
    const orgIdx = segments.indexOf(expectedOrg)
    if (orgIdx >= 1) {
      const candidate = segments[orgIdx - 1]
      if (STORAGE_NAMESPACE_PATTERN.test(candidate) && candidate !== 'public') {
        return candidate
      }
    }
    return undefined
  }

  const resolvePartitionCodeForOp = (namespace?: string, normalizedKey?: string): string => {
    if (input.partitionCode) return input.partitionCode
    if (namespace) return validateStorageNamespace(namespace)
    if (normalizedKey) {
      const derived = extractNamespaceFromKey(normalizedKey)
      if (derived) return derived
    }
    if (input.defaultNamespace) return validateStorageNamespace(input.defaultNamespace)
    return 'storage'
  }

  return {
    providerKey: driver.key,
    providerId: driver.providerId,
    capabilities: driver.capabilities,

    async putObject(req) {
      const namespace = validateStorageNamespace(req.namespace)
      const visibility: StorageObjectVisibility = req.visibility ?? 'private'
      const safeName = sanitizeStorageFileName(req.fileName)
      const targetKey = req.key
        ? assertKeyInStorageScope(req.key, scope, {
            namespace,
            requirePublic: visibility === 'public',
          })
        : buildScopedStorageKey({
            pathPrefix,
            namespace,
            visibility,
            scope,
            fileName: safeName,
          })

      if (visibility === 'private' && isPublicStorageKey(targetKey)) {
        throw new StorageDriverError(
          'scope_violation',
          'Private objects cannot be written under the reserved public/ prefix.',
        )
      }

      // Validate public URL signing secret before writing so post-store URL minting never leaks quota
      const publicMode: 'cdn' | 'app' = resolveProviderPublicBaseUrl(driver.key, env) ? 'cdn' : 'app'
      if (visibility === 'public' && publicMode === 'app') {
        buildPublicUrlForKey({
          providerKey: driver.key,
          key: targetKey,
          scope,
          fileName: safeName,
          contentType: req.contentType,
          mode: 'app',
          env,
        })
      }

      const shouldEnforceQuota = req.enforceQuota !== false && Boolean(quota)
      const partitionCode = resolvePartitionCodeForOp(namespace)
      let reservationId: string | null = null
      let finalized = false

      if (shouldEnforceQuota && quota) {
        const reserved = await quota.reserve({
          scope,
          bytes: req.buffer.length,
          providerKey: driver.key,
          storagePath: targetKey,
          partitionCode,
        })
        reservationId = reserved?.reservationId ?? null
      }

      try {
        const stored = await driver.store({
          partitionCode,
          orgId: scope.organizationId,
          tenantId: scope.tenantId,
          fileName: safeName,
          buffer: req.buffer,
          storagePath: targetKey,
          contentType: req.contentType,
        })
        if (reservationId && quota) {
          await quota.finalize({ reservationId, scope, actualBytes: req.buffer.length })
          finalized = true
        }
        const finalKey = stored.storagePath
        const downloadUrl = buildDownloadUrl(driver.key, finalKey)
        const publicUrl =
          visibility === 'public'
            ? buildPublicUrlForKey({
                providerKey: driver.key,
                key: finalKey,
                scope,
                fileName: safeName,
                contentType: req.contentType,
                mode: publicMode,
                env,
              }).url
            : undefined
        return {
          providerKey: driver.key,
          providerId: driver.providerId,
          key: finalKey,
          namespace,
          fileName: safeName,
          size: req.buffer.length,
          contentType: req.contentType,
          visibility,
          downloadUrl,
          ...(publicUrl ? { publicUrl } : {}),
          driverMeta: stored.driverMeta ?? null,
        }
      } catch (error) {
        if (!finalized) {
          const isCollision = isStorageDriverError(error) && error.code === 'object_already_exists'
          if (reservationId && quota) {
            try {
              if (!isCollision) {
                if (typeof driver.deletePendingUpload === 'function') {
                  await driver.deletePendingUpload(partitionCode, targetKey)
                } else {
                  await driver.deleteStrict(partitionCode, targetKey)
                }
              }
              await quota.release({ reservationId, scope })
            } catch {
              await quota.scheduleRecovery?.({ reservationId, scope }).catch(() => undefined)
            }
          }
        }
        throw error
      }
    },

    async putStream(req) {
      const namespace = validateStorageNamespace(req.namespace)
      const visibility: StorageObjectVisibility = req.visibility ?? 'private'
      const safeName = sanitizeStorageFileName(req.fileName)
      const targetKey = req.key
        ? assertKeyInStorageScope(req.key, scope, {
            namespace,
            requirePublic: visibility === 'public',
          })
        : buildScopedStorageKey({
            pathPrefix,
            namespace,
            visibility,
            scope,
            fileName: safeName,
          })

      if (visibility === 'private' && isPublicStorageKey(targetKey)) {
        throw new StorageDriverError(
          'scope_violation',
          'Private objects cannot be written under the reserved public/ prefix.',
        )
      }

      const publicMode: 'cdn' | 'app' = resolveProviderPublicBaseUrl(driver.key, env) ? 'cdn' : 'app'
      if (visibility === 'public' && publicMode === 'app') {
        buildPublicUrlForKey({
          providerKey: driver.key,
          key: targetKey,
          scope,
          fileName: safeName,
          contentType: req.contentType,
          mode: 'app',
          env,
        })
      }

      const partitionCode = resolvePartitionCodeForOp(namespace)
      const shouldEnforceQuota = req.enforceQuota !== false && Boolean(quota)

      if (typeof driver.storeStream !== 'function') {
        const buffer = await readStreamToBuffer(req.stream)
        return this.putObject({
          namespace,
          fileName: safeName,
          buffer,
          contentType: req.contentType,
          visibility,
          key: targetKey,
          enforceQuota: req.enforceQuota,
        })
      }

      let reservationId: string | null = null
      let finalized = false
      const reservedBytes = typeof req.sizeHintBytes === 'number' && req.sizeHintBytes > 0 ? req.sizeHintBytes : 0
      if (shouldEnforceQuota && quota && reservedBytes > 0) {
        const reserved = await quota.reserve({
          scope,
          bytes: reservedBytes,
          providerKey: driver.key,
          storagePath: targetKey,
          partitionCode,
        })
        reservationId = reserved?.reservationId ?? null
      }

      let countedBytes = 0
      const { PassThrough } = await import('node:stream')
      const counter = new PassThrough()
      counter.on('data', (chunk: Buffer | string) => {
        countedBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk)
      })
      req.stream.on('error', (err) => counter.destroy(err))
      req.stream.pipe(counter)

      try {
        const stored = await driver.storeStream({
          partitionCode,
          orgId: scope.organizationId,
          tenantId: scope.tenantId,
          fileName: safeName,
          stream: counter,
          storagePath: targetKey,
          contentType: req.contentType,
        })
        if (reservationId && quota) {
          await quota.finalize({ reservationId, scope, actualBytes: countedBytes })
          finalized = true
        }
        const finalKey = stored.storagePath
        const downloadUrl = buildDownloadUrl(driver.key, finalKey)
        const publicUrl =
          visibility === 'public'
            ? buildPublicUrlForKey({
                providerKey: driver.key,
                key: finalKey,
                scope,
                fileName: safeName,
                contentType: req.contentType,
                mode: publicMode,
                env,
              }).url
            : undefined
        return {
          providerKey: driver.key,
          providerId: driver.providerId,
          key: finalKey,
          namespace,
          fileName: safeName,
          size: countedBytes,
          contentType: req.contentType,
          visibility,
          downloadUrl,
          ...(publicUrl ? { publicUrl } : {}),
          driverMeta: stored.driverMeta ?? null,
        }
      } catch (error) {
        if (!finalized) {
          const isCollision = isStorageDriverError(error) && error.code === 'object_already_exists'
          if (!isCollision) {
            if (typeof driver.deletePendingUpload === 'function') {
              await driver.deletePendingUpload(partitionCode, targetKey).catch(() => undefined)
            } else {
              await driver.deleteStrict(partitionCode, targetKey).catch(() => undefined)
            }
          }
          if (reservationId && quota) {
            await quota.release({ reservationId, scope }).catch(async () => {
              await quota.scheduleRecovery?.({ reservationId: reservationId!, scope }).catch(() => undefined)
            })
          }
        }
        throw error
      }
    },

    async getObject(req) {
      const normalizedKey = assertKeyInStorageScope(req.key, scope, { namespace: req.namespace })
      const partitionCode = resolvePartitionCodeForOp(req.namespace, normalizedKey)
      return driver.read(partitionCode, normalizedKey)
    },

    async getStream(req) {
      const normalizedKey = assertKeyInStorageScope(req.key, scope, { namespace: req.namespace })
      const partitionCode = resolvePartitionCodeForOp(req.namespace, normalizedKey)
      if (typeof driver.readStream === 'function') {
        return driver.readStream(partitionCode, normalizedKey)
      }
      const { Readable } = await import('node:stream')
      const { buffer } = await driver.read(partitionCode, normalizedKey)
      return Readable.from(buffer)
    },

    async toLocalPath(req) {
      const normalizedKey = assertKeyInStorageScope(req.key, scope, { namespace: req.namespace })
      const partitionCode = resolvePartitionCodeForOp(req.namespace, normalizedKey)
      return driver.toLocalPath(partitionCode, normalizedKey)
    },

    async deleteObject(req) {
      const normalizedKey = assertKeyInStorageScope(req.key, scope, { namespace: req.namespace })
      const partitionCode = resolvePartitionCodeForOp(req.namespace, normalizedKey)
      await driver.deleteStrict(partitionCode, normalizedKey)
    },

    async deletePendingUpload(req) {
      const normalizedKey = assertKeyInStorageScope(req.key, scope, { namespace: req.namespace })
      const partitionCode = resolvePartitionCodeForOp(req.namespace, normalizedKey)
      if (typeof driver.deletePendingUpload === 'function') {
        await driver.deletePendingUpload(partitionCode, normalizedKey)
      } else {
        await driver.deleteStrict(partitionCode, normalizedKey)
      }
    },

    async listObjects(req) {
      if (!driver.capabilities.listObjects || typeof driver.listObjects !== 'function') {
        throw new StorageDriverError(
          'capability_unsupported',
          `Storage provider "${driver.providerId}" does not support listObjects.`,
        )
      }
      const namespace = validateStorageNamespace(req.namespace)
      const subPrefix = req.prefix ? normalizeStoragePathPrefix(req.prefix).replace(/\/$/, '') : ''
      const scopedBase = `${pathPrefix}${namespace}/org_${scope.organizationId}/tenant_${scope.tenantId}/`
      const fullPrefix = subPrefix ? `${scopedBase}${subPrefix}` : scopedBase
      const maxKeys = Math.max(1, Math.min(1000, Math.floor(req.maxKeys ?? 100)))
      const listed = await driver.listObjects({
        prefix: fullPrefix,
        maxKeys,
        continuationToken: req.continuationToken,
      })
      const filteredFiles = listed.files.filter((file) => {
        try {
          assertKeyInStorageScope(file.key, scope, { namespace })
          return true
        } catch {
          return false
        }
      })
      return {
        files: filteredFiles,
        truncated: listed.truncated,
        ...(listed.nextContinuationToken ? { nextContinuationToken: listed.nextContinuationToken } : {}),
      }
    },

    getPublicUrl(req) {
      return buildPublicUrlForKey({
        providerKey: driver.key,
        key: req.key,
        scope,
        fileName: req.fileName,
        expiresInSeconds: req.expiresInSeconds,
        mode: req.mode,
        env,
      })
    },

    async getSignedUrl(req) {
      if (!driver.capabilities.signedUrls || typeof driver.getSignedUrl !== 'function') {
        throw new StorageDriverError(
          'capability_unsupported',
          `Storage provider "${driver.providerId}" does not support signed URLs.`,
        )
      }
      const normalizedKey = assertKeyInStorageScope(req.key, scope, { namespace: req.namespace })
      const expiresInSeconds = Math.max(60, Math.min(604_800, Math.floor(req.expiresInSeconds ?? 3600)))
      const url = await driver.getSignedUrl({
        storagePath: normalizedKey,
        operation: req.operation,
        expiresInSeconds,
        contentType: req.contentType,
        contentLength: req.contentLength,
        createOnly: req.createOnly,
      })
      return {
        url,
        expiresAt: new Date(Date.now() + expiresInSeconds * 1000),
      }
    },

    async probe(signal) {
      if (typeof driver.probe === 'function') {
        return driver.probe(signal)
      }
      return { ok: true }
    },
  }
}

export function createStorageProviderService(
  options: CreateStorageProviderServiceOptions = {},
): StorageProviderService {
  const env = options.env ?? process.env

  return {
    listProviders() {
      return getStorageProviderCatalog(env)
    },

    getProvider(providerKeyOrId) {
      return getStorageProviderCatalogEntry(providerKeyOrId, env)
    },

    getDefaultProviderKey() {
      return getDefaultStorageProviderKey(env)
    },

    async forDefault(opts) {
      const defaultKey = getDefaultStorageProviderKey(env)
      return this.forProvider(defaultKey, opts)
    },

    async forProvider(providerKeyOrId, opts) {
      const scope = validateStorageScope(opts.scope)
      if (opts.config) {
        const secretKeys = findForbiddenStorageConfigSecretKeys(opts.config)
        if (secretKeys.length > 0) {
          throw new StorageDriverError(
            'invalid_config',
            `Caller storage config cannot contain secret keys: ${secretKeys.join(', ')}.`,
          )
        }
      }
      const driver = await resolveStorageProvider(providerKeyOrId, {
        scope,
        config: opts.config,
        namespace: opts.namespace,
        isSuperAdmin: opts.isSuperAdmin,
        env,
      })
      const pathPrefix =
        opts.config && typeof opts.config.pathPrefix === 'string' ? opts.config.pathPrefix : undefined
      return createScopedStorageClient({
        driver,
        scope,
        defaultNamespace: opts.namespace,
        pathPrefix,
        env,
        quota: options.quota,
      })
    },

    async forPartition(partitionCode, scopeInput) {
      const scope = validateStorageScope(scopeInput)
      if (!options.resolvePartitionDriver) {
        throw new StorageDriverError(
          'not_registered',
          'Partition resolution is not wired in this storageProviderService instance.',
        )
      }
      const driver = await options.resolvePartitionDriver(partitionCode, scope)
      return createScopedStorageClient({
        driver,
        scope,
        partitionCode,
        env,
        quota: options.quota,
      })
    },

    async forObject(ref, scopeInput) {
      const scope = validateStorageScope(scopeInput)
      assertKeyInStorageScope(ref.key, scope)
      if (ref.partitionCode && options.resolvePartitionDriver) {
        try {
          const partitionDriver = await options.resolvePartitionDriver(ref.partitionCode, scope)
          if (partitionDriver.key === ref.providerKey) {
            return createScopedStorageClient({
              driver: partitionDriver,
              scope,
              partitionCode: ref.partitionCode,
              env,
              quota: options.quota,
            })
          }
        } catch (err) {
          if (isStorageDriverError(err) && err.code === 'edition_unavailable') throw err
        }
      }
      return this.forProvider(ref.providerKey, { scope })
    },
  }
}

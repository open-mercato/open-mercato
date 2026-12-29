import { randomUUID } from 'node:crypto'
import { StorageDriverError } from '@open-mercato/shared/lib/storage/storage-driver'

export interface StorageObjectScope {
  readonly organizationId?: string | null
  readonly tenantId?: string | null
}

export interface ScopedStorageObjectRecord {
  readonly key: string
}

export interface BuildStorageObjectKeyInput {
  readonly pathPrefix?: string | null
  readonly namespace?: string | null
  readonly partitionCode?: string | null
  readonly orgId?: string | null
  readonly tenantId?: string | null
  readonly fileName: string
  readonly visibility?: 'private' | 'public'
  readonly nowMs?: number
  readonly uniqueSuffix?: string
}

export interface AssertStorageKeyScopedOptions {
  readonly pathPrefix?: string | null
  readonly namespace?: string | null
  readonly partitionCode?: string | null
  readonly allowShared?: boolean
}

export interface AssertStorageListPrefixScopedOptions {
  readonly pathPrefix?: string | null
  readonly namespace?: string | null
  readonly partitionCode?: string | null
  readonly requireScopeSegments?: boolean
}

const SHARED_ORG_SEGMENT = 'org_shared'
const SHARED_TENANT_SEGMENT = 'tenant_shared'
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/
const UNIQUE_SUFFIX_PATTERN = /^[a-zA-Z0-9_-]{4,64}$/

function validateScopeIdentifier(value: string, fieldName: string): string {
  const trimmed = value.trim()
  if (
    !trimmed ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    CONTROL_CHAR_PATTERN.test(trimmed)
  ) {
    throw new StorageDriverError('scope_violation', `Invalid characters in storage ${fieldName}.`)
  }
  return trimmed
}

function resolveValidatedScope(
  scope: StorageObjectScope | null | undefined,
): { readonly orgSegment: string; readonly tenantSegment: string } | null {
  if (!scope) return null
  const rawOrg = typeof scope.organizationId === 'string' ? scope.organizationId.trim() : ''
  const rawTenant = typeof scope.tenantId === 'string' ? scope.tenantId.trim() : ''
  if (!rawOrg && !rawTenant) return null
  if (!rawOrg || !rawTenant) {
    throw new StorageDriverError(
      'scope_violation',
      'Storage operation requires both organizationId and tenantId (partial scope is rejected).',
    )
  }
  const orgId = validateScopeIdentifier(rawOrg, 'organizationId')
  const tenantId = validateScopeIdentifier(rawTenant, 'tenantId')
  return {
    orgSegment: `org_${orgId}`,
    tenantSegment: `tenant_${tenantId}`,
  }
}

export function trimSlashes(value: string): string {
  let start = 0
  let end = value.length
  while (start < end && value.charCodeAt(start) === 47) start += 1
  while (end > start && value.charCodeAt(end - 1) === 47) end -= 1
  return start === 0 && end === value.length ? value : value.slice(start, end)
}

export function trimTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1
  return end === value.length ? value : value.slice(0, end)
}

function extractBaseFileName(raw: string): string {
  const lastSlash = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\'))
  return lastSlash >= 0 ? raw.slice(lastSlash + 1) : raw
}

export function normalizeObjectPathPrefix(pathPrefix?: string | null): string {
  if (pathPrefix == null) return ''
  const trimmed = pathPrefix.trim()
  if (!trimmed) return ''
  if (trimmed.includes('\\') || CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new StorageDriverError('path_traversal', 'Storage pathPrefix contains unsafe characters.')
  }
  const stripped = trimSlashes(trimmed)
  if (!stripped) return ''
  const segments = stripped.split('/')
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new StorageDriverError('path_traversal', 'Storage pathPrefix contains disallowed path segments.')
  }
  return `${segments.join('/')}/`
}

export function sanitizeObjectFileName(fileName?: string | null): string {
  const raw = typeof fileName === 'string' ? fileName : ''
  const base = extractBaseFileName(raw)
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '')
  return cleaned.length > 0 ? cleaned.slice(0, 180) : 'file'
}

function validateNamespaceSegment(raw: string | null | undefined): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed === 'public' ||
    trimmed.startsWith('org_') ||
    trimmed.startsWith('tenant_') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    CONTROL_CHAR_PATTERN.test(trimmed)
  ) {
    throw new StorageDriverError(
      'invalid_config',
      'Storage namespace/partitionCode must be a single non-empty safe path segment.',
    )
  }
  return trimmed
}

function assertSafeKeyPath(key: string): string {
  const trimmed = typeof key === 'string' ? key.trim() : ''
  if (
    !trimmed ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.includes('//') ||
    trimmed.includes('\\') ||
    CONTROL_CHAR_PATTERN.test(trimmed)
  ) {
    throw new StorageDriverError('path_traversal', 'Storage object key has an invalid format.')
  }
  const segments = trimmed.split('/')
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new StorageDriverError('path_traversal', 'Storage object key contains disallowed traversal segment.')
  }
  return trimmed
}

function assertSafePrefixPath(prefix: string): string {
  const trimmed = typeof prefix === 'string' ? prefix.trim() : ''
  if (!trimmed) return ''
  if (
    trimmed.startsWith('/') ||
    trimmed.includes('//') ||
    trimmed.includes('\\') ||
    CONTROL_CHAR_PATTERN.test(trimmed)
  ) {
    throw new StorageDriverError('path_traversal', 'Storage list prefix has an invalid format.')
  }
  const withoutTrailingSlash = trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed
  const segments = withoutTrailingSlash.split('/')
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new StorageDriverError('path_traversal', 'Storage list prefix contains disallowed traversal segment.')
  }
  return trimmed
}

function stripRequiredPathPrefix(value: string, normalizedPathPrefix: string, isPrefixQuery: boolean): string {
  if (!normalizedPathPrefix) return value
  if (value.startsWith(normalizedPathPrefix)) {
    return value.slice(normalizedPathPrefix.length)
  }
  if (isPrefixQuery) {
    const prefixWithoutSlash = normalizedPathPrefix.slice(0, -1)
    if (!value || value === prefixWithoutSlash) {
      return ''
    }
  }
  throw new StorageDriverError(
    'scope_violation',
    'Storage key is outside the configured pathPrefix.',
  )
}

/**
 * Builds the canonical tenant+namespace object key:
 * `{pathPrefix}[public/]{namespace}/org_<orgId>/tenant_<tenantId>/<ts>_<uuid>_<safeName>`.
 */
export function buildStorageObjectKey(input: BuildStorageObjectKeyInput): string {
  const prefix = normalizeObjectPathPrefix(input.pathPrefix)
  const namespace = validateNamespaceSegment(input.namespace ?? input.partitionCode)

  const rawOrg = typeof input.orgId === 'string' ? input.orgId.trim() : ''
  const rawTenant = typeof input.tenantId === 'string' ? input.tenantId.trim() : ''
  let orgSegment: string
  let tenantSegment: string
  if (!rawOrg && !rawTenant) {
    orgSegment = SHARED_ORG_SEGMENT
    tenantSegment = SHARED_TENANT_SEGMENT
  } else if (rawOrg && rawTenant) {
    orgSegment = `org_${validateScopeIdentifier(rawOrg, 'orgId')}`
    tenantSegment = `tenant_${validateScopeIdentifier(rawTenant, 'tenantId')}`
  } else {
    throw new StorageDriverError(
      'scope_violation',
      'Storage key requires both orgId and tenantId (partial scope is rejected).',
    )
  }

  const safeName = sanitizeObjectFileName(input.fileName)
  const timestamp =
    typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? Math.floor(input.nowMs) : Date.now()
  const uniqueSuffix = input.uniqueSuffix ?? randomUUID().replace(/-/g, '').slice(0, 12)
  if (!UNIQUE_SUFFIX_PATTERN.test(uniqueSuffix)) {
    throw new StorageDriverError('invalid_config', 'Invalid uniqueSuffix for storage object key.')
  }
  const visibilityPrefix = input.visibility === 'public' ? 'public/' : ''

  return `${prefix}${visibilityPrefix}${namespace}/${orgSegment}/${tenantSegment}/${timestamp}_${uniqueSuffix}_${safeName}`
}

/**
 * Validates that `key` is free of traversal, contained in any configured `pathPrefix`
 * and `namespace`/`partitionCode`, and strictly scoped to the caller's `org_<orgId>/tenant_<tenantId>`.
 */
export function assertStorageKeyScoped(
  key: string,
  scope: StorageObjectScope | null | undefined,
  options: AssertStorageKeyScopedOptions = {},
): string {
  const normalizedKey = assertSafeKeyPath(key)
  const normalizedPathPrefix = normalizeObjectPathPrefix(options.pathPrefix)
  const validatedScope = resolveValidatedScope(scope)
  const expectedNamespace =
    options.namespace != null || options.partitionCode != null
      ? validateNamespaceSegment(options.namespace ?? options.partitionCode)
      : null

  const relativeKey = stripRequiredPathPrefix(normalizedKey, normalizedPathPrefix, false)
  const segments = relativeKey.split('/').filter(Boolean)
  if (segments.length === 0) {
    throw new StorageDriverError('path_traversal', 'Storage object key is empty after prefix stripping.')
  }

  let scopeIndex = -1
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (segments[i].startsWith('org_') && segments[i + 1].startsWith('tenant_')) {
      scopeIndex = i
      break
    }
  }

  // Reject any additional or stray org_* / tenant_* segments anywhere in the key
  for (let i = 0; i < segments.length; i += 1) {
    if (scopeIndex >= 0 && (i === scopeIndex || i === scopeIndex + 1)) continue
    if (segments[i].startsWith('org_') || segments[i].startsWith('tenant_')) {
      throw new StorageDriverError(
        'scope_violation',
        'Storage object key contains conflicting tenant/organization segments.',
      )
    }
  }

  if (validatedScope) {
    if (scopeIndex < 0 || scopeIndex + 2 >= segments.length) {
      throw new StorageDriverError(
        'scope_violation',
        'Storage object key is missing required tenant/organization scope segments.',
      )
    }
    const orgMatches = segments[scopeIndex] === validatedScope.orgSegment
    const tenantMatches = segments[scopeIndex + 1] === validatedScope.tenantSegment
    const isShared =
      options.allowShared === true &&
      segments[scopeIndex] === SHARED_ORG_SEGMENT &&
      segments[scopeIndex + 1] === SHARED_TENANT_SEGMENT
    if (!(orgMatches && tenantMatches) && !isShared) {
      throw new StorageDriverError(
        'scope_violation',
        'Storage object key is outside the active tenant/organization scope.',
      )
    }
  }

  if (expectedNamespace) {
    const isPrivateMatch = segments[0] === expectedNamespace && (scopeIndex < 0 || scopeIndex === 1)
    const isPublicMatch =
      segments[0] === 'public' && segments[1] === expectedNamespace && (scopeIndex < 0 || scopeIndex === 2)
    if (!isPrivateMatch && !isPublicMatch) {
      throw new StorageDriverError(
        'scope_violation',
        'Storage object key does not belong to the requested namespace.',
      )
    }
  }

  return normalizedKey
}

export function isStorageKeyScoped(
  key: string,
  scope: StorageObjectScope | null | undefined,
  options: AssertStorageKeyScopedOptions = {},
): boolean {
  // Partial scope must still fail closed rather than returning false silently when misconfigured?
  // Note: callers using filterScopedObjects validate scope upfront; isStorageKeyScoped returns boolean safely.
  try {
    assertStorageKeyScoped(key, scope, options)
    return true
  } catch {
    return false
  }
}

/**
 * Validates that a list prefix cannot escape the configured `pathPrefix`,
 * optional `namespace`, or active tenant/organization scope.
 */
export function assertStorageListPrefixScoped(
  prefix: string,
  scope: StorageObjectScope | null | undefined,
  options: AssertStorageListPrefixScopedOptions = {},
): string {
  const normalizedPrefix = assertSafePrefixPath(prefix)
  const normalizedPathPrefix = normalizeObjectPathPrefix(options.pathPrefix)
  const validatedScope = resolveValidatedScope(scope)
  const expectedNamespace =
    options.namespace != null || options.partitionCode != null
      ? validateNamespaceSegment(options.namespace ?? options.partitionCode)
      : null
  const requireScopeSegments = options.requireScopeSegments !== false

  const relativePrefix = stripRequiredPathPrefix(normalizedPrefix, normalizedPathPrefix, true)
  let effectivePrefix =
    normalizedPathPrefix && !normalizedPrefix.startsWith(normalizedPathPrefix)
      ? normalizedPathPrefix
      : normalizedPrefix

  const segments = relativePrefix.split('/').filter(Boolean)

  if (expectedNamespace) {
    if (segments.length === 0) {
      if (!validatedScope || !requireScopeSegments) {
        effectivePrefix = `${normalizedPathPrefix}${expectedNamespace}/`
      }
    } else {
      const first = segments[0]
      if (first === 'public') {
        if (segments.length === 1 || segments[1] !== expectedNamespace) {
          throw new StorageDriverError(
            'scope_violation',
            'Storage list prefix does not belong to the requested namespace.',
          )
        }
      } else if (first !== expectedNamespace) {
        throw new StorageDriverError(
          'scope_violation',
          'Storage list prefix does not belong to the requested namespace.',
        )
      }
    }
  }

  let orgIndex = -1
  let tenantIndex = -1
  if (validatedScope) {
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]
      if (seg.startsWith('org_')) {
        if (orgIndex >= 0 || seg !== validatedScope.orgSegment) {
          throw new StorageDriverError(
            'scope_violation',
            'Storage list prefix targets a different organization scope.',
          )
        }
        orgIndex = i
      } else if (seg.startsWith('tenant_')) {
        if (
          tenantIndex >= 0 ||
          orgIndex < 0 ||
          i !== orgIndex + 1 ||
          seg !== validatedScope.tenantSegment
        ) {
          throw new StorageDriverError(
            'scope_violation',
            'Storage list prefix targets a different tenant scope.',
          )
        }
        tenantIndex = i
      }
    }
    if (expectedNamespace && orgIndex >= 0) {
      const expectedOrgIndex = segments[0] === 'public' ? 2 : 1
      if (orgIndex !== expectedOrgIndex) {
        throw new StorageDriverError(
          'scope_violation',
          'Storage list prefix does not match expected namespace/scope layout.',
        )
      }
    }
    if (requireScopeSegments && (orgIndex < 0 || tenantIndex < 0)) {
      throw new StorageDriverError(
        'scope_violation',
        'Storage list prefix must include the active organization and tenant scope segments.',
      )
    }
  }

  // Clamp boundary-less prefixes ending on namespace, org_*, or tenant_* segments
  // to a trailing '/' so sibling prefixes (e.g. tenant_t10/ or invoices2/) cannot match.
  if (effectivePrefix && !effectivePrefix.endsWith('/') && segments.length > 0) {
    const lastIndex = segments.length - 1
    const lastSeg = segments[lastIndex]
    const endsOnNamespace =
      expectedNamespace !== null &&
      ((lastIndex === 0 && lastSeg === expectedNamespace) ||
        (lastIndex === 1 && segments[0] === 'public' && lastSeg === expectedNamespace))
    const endsOnScope = lastSeg.startsWith('org_') || lastSeg.startsWith('tenant_')
    if (endsOnNamespace || endsOnScope) {
      effectivePrefix = `${effectivePrefix}/`
    }
  }

  return effectivePrefix
}

/**
 * Filters a list of storage objects to only those strictly contained within
 * the caller's tenant/organization scope (and optional pathPrefix/namespace).
 */
export function filterScopedObjects<T extends ScopedStorageObjectRecord>(
  objects: readonly T[],
  scope: StorageObjectScope | null | undefined,
  options: AssertStorageKeyScopedOptions = {},
): T[] {
  // Validate scope & options upfront so partial scope or bad pathPrefix fails closed immediately.
  resolveValidatedScope(scope)
  normalizeObjectPathPrefix(options.pathPrefix)
  if (options.namespace != null || options.partitionCode != null) {
    validateNamespaceSegment(options.namespace ?? options.partitionCode)
  }
  return objects.filter((obj) => isStorageKeyScoped(obj.key, scope, options))
}

import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  getApiRouteManifests,
  type ApiRouteManifestEntry,
  type Module,
} from '@open-mercato/shared/modules/registry'
import { getModules } from '@open-mercato/shared/lib/modules/registry'
import { buildOpenApiDocument } from '@open-mercato/shared/lib/openapi'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { ApiKey } from '../../api_keys/data/entities'
import { isSessionBoundApiKey } from '../../api_keys/services/sessionKeyRoles'
import { Role } from '../../auth/data/entities'
import { Organization } from '../../directory/data/entities'
import { assertActorCanGrantRoles } from '../../auth/lib/grantChecks'
import type { RbacService } from '../../auth/services/rbacService'
import {
  OPENMERCATO_CALL_METHODS,
  type OpenMercatoApiKeyOption,
  type OpenMercatoCallMethod,
  type OpenMercatoEndpointOption,
} from './openmercato-call-options-types'

export type OpenMercatoCallScope = {
  tenantId: string
  organizationId?: string | null
}

export type OpenMercatoCallTranslator = (
  key: string,
  fallback: string,
  params?: Record<string, string | number>,
) => string

export type OpenMercatoCallGrantContext = {
  rbacService: RbacService
  actorId: string | null | undefined
}

export type OpenMercatoCallValidationOptions = {
  grant?: OpenMercatoCallGrantContext
  t?: OpenMercatoCallTranslator
  grantCeilingOnly?: boolean
}

const logger = createLogger('business_rules').child({ component: 'openmercato-call-options' })

const RESERVED_API_KEY_NAME_PREFIXES = ['__onetime__', '__business_rule_', '__workflow_', '__session_']

const fallbackTranslator: OpenMercatoCallTranslator = (_key, fallback, params) => {
  if (!params) return fallback
  return Object.entries(params).reduce(
    (text, [name, value]) => text.split(`{{${name}}}`).join(String(value)),
    fallback,
  )
}

const METHOD_ORDER = new Map<string, number>(
  OPENMERCATO_CALL_METHODS.map((method, index) => [method, index]),
)
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function isOpenMercatoCallMethod(value: string): value is OpenMercatoCallMethod {
  return OPENMERCATO_CALL_METHODS.includes(value as OpenMercatoCallMethod)
}

function hasPathSegment(path: string, segment: string): boolean {
  return path.split('/').some((part) => part === segment)
}

function isExcludedOpenMercatoEndpoint(endpoint: string): boolean {
  const path = endpoint.trim().replace(/\/+$/, '')
  return path === '/api/auth'
    || path.startsWith('/api/auth/')
    || path === '/api/business_rules/execute'
}

function isDiscoverableEndpointPath(path: string): boolean {
  if (!path.startsWith('/api/')) return false
  if (path.includes('{')) return false
  if (path.includes('[')) return false
  if (path.startsWith('/api/docs')) return false
  if (hasPathSegment(path, 'options')) return false
  if (path === '/api/business_rules/openmercato-call-options') return false
  return !isExcludedOpenMercatoEndpoint(path)
}

export function dedupeOpenMercatoEndpointOptions(
  options: OpenMercatoEndpointOption[],
): OpenMercatoEndpointOption[] {
  const deduped = new Map<string, OpenMercatoEndpointOption>()

  for (const option of options) {
    const existing = deduped.get(option.id)
    if (!existing) {
      deduped.set(option.id, option)
      continue
    }

    if ((!existing.summary && option.summary) || (!existing.operationId && option.operationId)) {
      deduped.set(option.id, {
        ...existing,
        label: option.label,
        summary: option.summary ?? existing.summary,
        operationId: option.operationId ?? existing.operationId,
      })
    }
  }

  return Array.from(deduped.values())
}

function sortEndpointOptions(options: OpenMercatoEndpointOption[]): OpenMercatoEndpointOption[] {
  return dedupeOpenMercatoEndpointOptions(options).sort((a, b) => {
    const pathCompare = a.path.localeCompare(b.path)
    if (pathCompare !== 0) return pathCompare
    return (METHOD_ORDER.get(a.method) ?? 99) - (METHOD_ORDER.get(b.method) ?? 99)
  })
}

export function collectOpenMercatoEndpointOptionsFromDocument(doc: { paths?: Record<string, any> }): OpenMercatoEndpointOption[] {
  const options: OpenMercatoEndpointOption[] = []

  for (const [path, methods] of Object.entries(doc.paths ?? {})) {
    if (!isDiscoverableEndpointPath(path)) continue
    for (const [rawMethod, operation] of Object.entries(methods ?? {})) {
      const method = rawMethod.toUpperCase()
      if (!isOpenMercatoCallMethod(method)) continue
      if (!operation || typeof operation !== 'object') continue
      const methodDoc = operation as Partial<OpenApiMethodDoc>
      if (methodDoc.deprecated === true) continue

      const summary = typeof methodDoc.summary === 'string' ? methodDoc.summary : null
      const operationId = typeof methodDoc.operationId === 'string' ? methodDoc.operationId : null

      options.push({
        id: `${method} ${path}`,
        path,
        method,
        label: summary ? `${method} ${path} - ${summary}` : `${method} ${path}`,
        summary,
        operationId,
      })
    }
  }

  return sortEndpointOptions(options)
}

export function collectOpenMercatoEndpointOptions(modules: Module[]): OpenMercatoEndpointOption[] {
  return collectOpenMercatoEndpointOptionsFromDocument(buildOpenApiDocument(modules))
}

function normalizeManifestPath(path: string): string {
  const prefixed = path.startsWith('/api/') ? path : `/api${path.startsWith('/') ? path : `/${path}`}`
  return prefixed.replace(/\/+$/, '') || '/api'
}

function getRouteMethodDoc(routeDoc: OpenApiRouteDoc | undefined, method: OpenMercatoCallMethod): OpenApiMethodDoc | undefined {
  return routeDoc?.methods?.[method]
}

async function collectOpenMercatoEndpointOptionsFromApiRouteManifests(
  routes: ApiRouteManifestEntry[],
  options: { failClosedOnLoadError?: boolean } = {},
): Promise<OpenMercatoEndpointOption[]> {
  const endpointOptions: OpenMercatoEndpointOption[] = []

  for (const route of routes) {
    const path = normalizeManifestPath(route.path)
    const candidateMethods = route.methods
      .map((method) => method.toUpperCase())
      .filter(isOpenMercatoCallMethod)
    if (candidateMethods.length === 0) continue
    if (!isDiscoverableEndpointPath(path)) continue

    let routeDoc: OpenApiRouteDoc | undefined
    try {
      const routeModule = await route.load()
      routeDoc = routeModule.openApi as OpenApiRouteDoc | undefined
    } catch (error) {
      if (options.failClosedOnLoadError) {
        logger.error('Failed to load API route manifest entry for CALL_OPEN_MERCATO check', {
          path,
          moduleId: route.moduleId,
          err: error,
        })
        reportTelemetryError(error, {
          module: 'business_rules',
          code: 'business_rules.openmercato_route_load_failed',
        })
        continue
      }
      routeDoc = undefined
    }

    for (const typedMethod of candidateMethods) {
      const methodDoc = getRouteMethodDoc(routeDoc, typedMethod)
      if (methodDoc?.deprecated === true) continue

      const summary = typeof methodDoc?.summary === 'string' ? methodDoc.summary : null
      const operationId = typeof methodDoc?.operationId === 'string' ? methodDoc.operationId : null
      endpointOptions.push({
        id: `${typedMethod} ${path}`,
        path,
        method: typedMethod,
        label: summary ? `${typedMethod} ${path} - ${summary}` : `${typedMethod} ${path}`,
        summary,
        operationId,
      })
    }
  }

  return sortEndpointOptions(endpointOptions)
}

export async function getCurrentOpenMercatoEndpointOptions(): Promise<OpenMercatoEndpointOption[]> {
  try {
    const moduleOptions = collectOpenMercatoEndpointOptions(getModules())
    if (moduleOptions.length > 0) return moduleOptions
  } catch {
    // The runtime app route registry is the source of truth when modules were not
    // registered in this package instance.
  }

  const apiRoutes = getApiRouteManifests()
  if (apiRoutes.length === 0) return []
  return collectOpenMercatoEndpointOptionsFromApiRouteManifests(apiRoutes, {
    failClosedOnLoadError: true,
  })
}

/**
 * Resolves a single CALL_OPEN_MERCATO endpoint option without eagerly loading
 * every API route module in the manifest. Preserves the same discoverability,
 * and deprecated-method checks as `getCurrentOpenMercatoEndpointOptions`.
 */
export async function findCurrentOpenMercatoEndpointOption(
  endpoint: string,
  method: string,
): Promise<OpenMercatoEndpointOption | null> {
  const normalizedMethod = method.trim().toUpperCase()
  if (!isDiscoverableEndpointPath(endpoint) || !isOpenMercatoCallMethod(normalizedMethod)) {
    return null
  }

  try {
    const moduleOptions = collectOpenMercatoEndpointOptions(getModules())
    if (moduleOptions.length > 0) {
      return findOpenMercatoEndpointOption(endpoint, normalizedMethod, moduleOptions)
    }
  } catch {
    // The runtime app route registry is the source of truth when modules were not
    // registered in this package instance.
  }

  const apiRoutes = getApiRouteManifests()
  if (apiRoutes.length === 0) return null
  const matchingRoutes = apiRoutes.filter((route) => (
    normalizeManifestPath(route.path) === endpoint
    && route.methods.some((routeMethod) => routeMethod.toUpperCase() === normalizedMethod)
  ))
  if (matchingRoutes.length === 0) return null
  const options = await collectOpenMercatoEndpointOptionsFromApiRouteManifests(matchingRoutes, {
    failClosedOnLoadError: true,
  })
  return findOpenMercatoEndpointOption(endpoint, normalizedMethod, options)
}

export function findOpenMercatoEndpointOption(
  endpoint: string,
  method: string,
  options: OpenMercatoEndpointOption[],
): OpenMercatoEndpointOption | null {
  const normalizedMethod = method.trim().toUpperCase()
  if (!endpoint.startsWith('/api/') || isExcludedOpenMercatoEndpoint(endpoint)) return null
  if (!isOpenMercatoCallMethod(normalizedMethod)) return null
  return options.find((option) => option.path === endpoint && option.method === normalizedMethod) ?? null
}

export function isSelectableOpenMercatoApiKeyProfile(key: Pick<
  ApiKey,
  'name' | 'sessionToken' | 'sessionUserId' | 'sessionSecretEncrypted' | 'opencodeSessionId'
> & Partial<Pick<ApiKey, 'sessionTokenHash'>>): boolean {
  if (isSessionBoundApiKey(key as ApiKey) || key.sessionToken) return false
  const name = typeof key.name === 'string' ? key.name : ''
  return !RESERVED_API_KEY_NAME_PREFIXES.some((prefix) => name.startsWith(prefix))
}

function readApiKeyRoleIds(apiKey: Pick<ApiKey, 'rolesJson'>): string[] {
  if (!Array.isArray(apiKey.rolesJson)) return []
  return apiKey.rolesJson.filter((roleId): roleId is string => typeof roleId === 'string' && roleId.length > 0)
}

export async function canActorUseOpenMercatoApiKeyProfile(input: {
  em: EntityManager
  rbacService: RbacService
  actorId: string | null | undefined
  tenantId: string
  organizationId?: string | null
  apiKey: Pick<ApiKey, 'rolesJson'>
<<<<<<< HEAD
=======
  assertRoles?: (roles: Role[]) => Promise<void>
  preloadedRolesById?: Map<string, Role>
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
}): Promise<boolean> {
  if (!input.actorId) return false
  const roleIds = Array.from(new Set(readApiKeyRoleIds(input.apiKey)))
  if (roleIds.length === 0) return false
  let roles: Role[]
  if (input.preloadedRolesById) {
    roles = roleIds
      .map((id) => input.preloadedRolesById!.get(id))
      .filter((role): role is Role => Boolean(role))
  } else {
    roles = (await findWithDecryption(
      input.em,
      Role,
      { id: { $in: roleIds }, deletedAt: null },
      undefined,
      { tenantId: input.tenantId, organizationId: input.organizationId ?? null },
    )) as Role[]
  }
  if (roles.length !== roleIds.length) return false
  try {
    await assertActorCanGrantRoles({
      em: input.em,
      rbacService: input.rbacService,
      actorUserId: input.actorId,
      tenantId: input.tenantId,
      organizationId: input.organizationId ?? null,
      roles,
      requireBoundRbac: true,
    })
    return true
  } catch (error) {
    if (isCrudHttpError(error) && error.status === 403) return false
    throw error
  }
}

export async function listOpenMercatoApiKeyOptions(
  em: EntityManager,
  scope: OpenMercatoCallScope,
  grant?: OpenMercatoCallGrantContext,
): Promise<OpenMercatoApiKeyOption[]> {
  const filters: Record<string, any> = {
    tenantId: scope.tenantId,
    deletedAt: null,
  }
  if (scope.organizationId) {
    filters.organizationId = scope.organizationId
  }

  const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null }
  const keys = (await findWithDecryption(
    em,
    ApiKey,
    filters,
    { orderBy: { name: 'asc' } },
    decryptScope,
  )) as ApiKey[]
  const now = Date.now()
  const selectableKeys = keys.filter((key) => (
    (!key.expiresAt || key.expiresAt.getTime() > now) && isSelectableOpenMercatoApiKeyProfile(key)
  ))
<<<<<<< HEAD
=======

  const allCandidateRoleIds = new Set<string>()
  for (const key of selectableKeys) {
    for (const roleId of readApiKeyRoleIds(key)) {
      allCandidateRoleIds.add(roleId)
    }
  }
  const preloadedRoles = allCandidateRoleIds.size > 0
    ? (await findWithDecryption(
        em,
        Role,
        { id: { $in: Array.from(allCandidateRoleIds) }, deletedAt: null },
        undefined,
        decryptScope,
      )) as Role[]
    : []
  const preloadedRolesById = new Map(preloadedRoles.map((role) => [String(role.id), role]))

  const sharedGrantChecks = grant && grant.actorId && typeof createCurrentGrantChecks === 'function'
    ? createCurrentGrantChecks({
      em,
      rbacService: grant.rbacService,
      actorUserId: grant.actorId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId ?? null,
      requireBoundRbac: true,
    })
    : null
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
  const grantableRoleIds = new Map<string, boolean>()
  const canGrantRole = async (roleId: string): Promise<boolean> => {
    if (!grant) return true
    const cached = grantableRoleIds.get(roleId)
    if (cached !== undefined) return cached
    const grantable = await canActorUseOpenMercatoApiKeyProfile({
      em,
      rbacService: grant.rbacService,
      actorId: grant.actorId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId ?? null,
      apiKey: { rolesJson: [roleId] },
<<<<<<< HEAD
=======
      assertRoles: sharedGrantChecks?.assertRoles,
      preloadedRolesById,
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
    })
    grantableRoleIds.set(roleId, grantable)
    return grantable
  }
  const activeKeys: ApiKey[] = []
  for (const key of selectableKeys) {
    const keyRoleIds = readApiKeyRoleIds(key)
    if (grant && keyRoleIds.length === 0) continue
    let grantable = true
    for (const roleId of keyRoleIds) {
      if (!await canGrantRole(roleId)) {
        grantable = false
        break
      }
    }
    if (grantable) activeKeys.push(key)
  }

  const organizationIds = new Set<string>()
  for (const key of activeKeys) {
    if (key.organizationId) organizationIds.add(String(key.organizationId))
  }

  const organizations = organizationIds.size > 0
    ? (await findWithDecryption(
        em,
        Organization,
        { id: { $in: Array.from(organizationIds) } },
        undefined,
        decryptScope,
      )) as Organization[]
    : []
  const roleMap = new Map(preloadedRoles.map((role) => [String(role.id), role.name ?? null]))
  const orgMap = new Map(organizations.map((org) => [String(org.id), org.name ?? null]))

  return activeKeys.map((key) => ({
    id: key.id,
    name: key.name,
    keyPrefix: key.keyPrefix,
    organizationId: key.organizationId ?? null,
    organizationName: key.organizationId ? orgMap.get(String(key.organizationId)) ?? null : null,
    roles: Array.isArray(key.rolesJson)
      ? key.rolesJson.map((roleId) => ({
          id: String(roleId),
          name: roleMap.get(String(roleId)) ?? null,
        }))
      : [],
  }))
}

export async function resolveOpenMercatoApiKeyProfile(
  em: EntityManager,
  apiKeyId: string,
  scope: OpenMercatoCallScope,
): Promise<ApiKey | null> {
  if (!apiKeyId || typeof apiKeyId !== 'string') return null
  if (!UUID_RE.test(apiKeyId)) return null
  const filters: Record<string, any> = {
    id: apiKeyId,
    tenantId: scope.tenantId,
    deletedAt: null,
  }
  if (scope.organizationId) {
    filters.organizationId = scope.organizationId
  }

  const key = await findOneWithDecryption(
    em,
    ApiKey,
    filters,
    undefined,
    { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
  )
  if (!key) return null
  if (key.expiresAt && key.expiresAt.getTime() <= Date.now()) return null
  if (!isSelectableOpenMercatoApiKeyProfile(key)) return null
  return key
}

export async function validateOpenMercatoCallActions(
  em: EntityManager,
  actions: unknown,
  scope: OpenMercatoCallScope,
  endpointOptions?: OpenMercatoEndpointOption[],
  options: OpenMercatoCallValidationOptions = {},
): Promise<string[]> {
  if (!Array.isArray(actions) || actions.length === 0) return []

  const translate = options.t ?? fallbackTranslator
  const errors: string[] = []
  const endpointAvailabilityCache = new Map<string, boolean>()
  const apiKeyCache = new Map<string, ApiKey | null>()
  const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null }

  // Batch-load referenced API keys when em.find is available and multiple unique keys are present
  const candidateKeyIds = Array.from(new Set(
    actions
      .filter((action): action is { type?: string; config?: Record<string, unknown> } => (
        Boolean(action && typeof action === 'object' && (action as { type?: string }).type === 'CALL_OPEN_MERCATO')
      ))
      .map((action) => typeof action.config?.apiKeyId === 'string' ? action.config.apiKeyId : '')
      .filter((id) => UUID_RE.test(id)),
  ))

  if (candidateKeyIds.length > 1 && typeof (em as Partial<EntityManager>).find === 'function') {
    const keyFilters: FilterQuery<ApiKey> = {
      id: { $in: candidateKeyIds },
      tenantId: scope.tenantId,
      deletedAt: null,
    }
    if (scope.organizationId) {
      keyFilters.organizationId = scope.organizationId
    }
    const loadedKeys = (await findWithDecryption(em, ApiKey, keyFilters, undefined, decryptScope)) as ApiKey[]
    const now = Date.now()
    for (const id of candidateKeyIds) apiKeyCache.set(id, null)
    for (const key of loadedKeys) {
      if (key.expiresAt && key.expiresAt.getTime() <= now) continue
      if (!isSelectableOpenMercatoApiKeyProfile(key)) continue
      apiKeyCache.set(String(key.id), key)
    }
  }

  const resolveKey = async (apiKeyId: string): Promise<ApiKey | null> => {
    if (!apiKeyId || !UUID_RE.test(apiKeyId)) return null
    if (apiKeyCache.has(apiKeyId)) return apiKeyCache.get(apiKeyId) ?? null
    const loaded = await resolveOpenMercatoApiKeyProfile(em, apiKeyId, scope)
    apiKeyCache.set(apiKeyId, loaded)
    return loaded
  }

  // Pre-resolve shared grant checks and batch-load referenced roles when possible
  const sharedGrantChecks = options.grant && options.grant.actorId && typeof createCurrentGrantChecks === 'function'
    ? createCurrentGrantChecks({
      em,
      rbacService: options.grant.rbacService,
      actorUserId: options.grant.actorId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId ?? null,
      requireBoundRbac: true,
    })
    : null

  let preloadedRolesById: Map<string, Role> | undefined
  if (options.grant && candidateKeyIds.length > 0 && typeof (em as Partial<EntityManager>).find === 'function') {
    for (const id of candidateKeyIds) {
      await resolveKey(id)
    }
    const allRoleIds = new Set<string>()
    for (const key of apiKeyCache.values()) {
      if (!key) continue
      for (const roleId of readApiKeyRoleIds(key)) {
        allRoleIds.add(roleId)
      }
    }
    if (allRoleIds.size > 0) {
      const roles = (await findWithDecryption(
        em,
        Role,
        { id: { $in: Array.from(allRoleIds) }, deletedAt: null },
        undefined,
        decryptScope,
      )) as Role[]
      preloadedRolesById = new Map(roles.map((role) => [String(role.id), role]))
    }
  }

  for (const [index, action] of actions.entries()) {
    if (!action || typeof action !== 'object') continue
    const typedAction = action as { type?: string; config?: Record<string, unknown> }
    if (typedAction.type !== 'CALL_OPEN_MERCATO') continue

    const config = typedAction.config ?? {}
    const endpoint = typeof config.endpoint === 'string' ? config.endpoint : ''
    const method = typeof config.method === 'string' ? config.method : ''
    const apiKeyId = typeof config.apiKeyId === 'string' ? config.apiKeyId : ''
    const params = { index: index + 1 }

    let endpointUnavailable = isExcludedOpenMercatoEndpoint(endpoint)
    if (!endpointUnavailable && !options.grantCeilingOnly) {
      if (endpointOptions) {
        endpointUnavailable = !findOpenMercatoEndpointOption(endpoint, method, endpointOptions)
      } else {
        const lookupKey = JSON.stringify([method.trim().toUpperCase(), endpoint])
        let available = endpointAvailabilityCache.get(lookupKey)
        if (available === undefined) {
          available = Boolean(await findCurrentOpenMercatoEndpointOption(endpoint, method))
          endpointAvailabilityCache.set(lookupKey, available)
        }
        endpointUnavailable = !available
      }
    }
    if (endpointUnavailable) {
      errors.push(translate(
        'business_rules.errors.openMercatoCall.endpointUnavailable',
        'Action {{index}}: selected OpenMercato endpoint is not available',
        params,
      ))
    }

    if (options.grantCeilingOnly) {
      const storedApiKey = await resolveKey(apiKeyId)
      if (storedApiKey && options.grant && readApiKeyRoleIds(storedApiKey).length > 0 && !await canActorUseOpenMercatoApiKeyProfile({
        em,
        rbacService: options.grant.rbacService,
        actorId: options.grant.actorId,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId ?? null,
        apiKey: storedApiKey,
        assertRoles: sharedGrantChecks?.assertRoles,
        preloadedRolesById,
      })) {
        errors.push(translate(
          'business_rules.errors.openMercatoCall.apiKeyRolesNotGrantable',
          'Action {{index}}: you cannot use the selected API key profile because it has roles you cannot grant',
          params,
        ))
      }
      continue
    }

    const apiKey = await resolveKey(apiKeyId)
    if (!apiKey) {
      errors.push(translate(
        'business_rules.errors.openMercatoCall.apiKeyUnavailable',
        'Action {{index}}: selected API key profile is not available',
        params,
      ))
    } else if (readApiKeyRoleIds(apiKey).length === 0) {
      errors.push(translate(
        'business_rules.errors.openMercatoCall.apiKeyWithoutRoles',
        'Action {{index}}: selected API key profile has no roles',
        params,
      ))
    } else if (options.grant && !await canActorUseOpenMercatoApiKeyProfile({
      em,
      rbacService: options.grant.rbacService,
      actorId: options.grant.actorId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId ?? null,
      apiKey,
      assertRoles: sharedGrantChecks?.assertRoles,
      preloadedRolesById,
    })) {
      errors.push(translate(
        'business_rules.errors.openMercatoCall.apiKeyRolesNotGrantable',
        'Action {{index}}: you cannot use the selected API key profile because it has roles you cannot grant',
        params,
      ))
    }
  }

  return errors
}

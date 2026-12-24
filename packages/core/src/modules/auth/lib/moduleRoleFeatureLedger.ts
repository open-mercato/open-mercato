import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { Module } from '@open-mercato/shared/modules/registry'
import { hasFeature } from '@open-mercato/shared/security/features'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { Role, RoleAcl } from '@open-mercato/core/modules/auth/data/entities'
import { Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { ensureRoleAclFor } from './setup-app'
import { normalizeSeededRoleKey } from './reservedRoles'

const logger = createLogger('auth').child({ component: 'module-role-feature-ledger' })

export const DEFAULT_ROLE_FEATURES_LEDGER_MODULE_ID = 'auth'
export const DEFAULT_ROLE_FEATURES_LEDGER_NAME = 'default_role_features_applied'

const ledgerSchema = z.record(z.string(), z.record(z.string(), z.array(z.string())))

export type DefaultRoleFeaturesLedger = z.infer<typeof ledgerSchema>

export type ModuleRoleFeatureGrant = {
  moduleId: string
  roleName: string
  features: string[]
}

export type ModuleRoleFeaturePlan = {
  grants: ModuleRoleFeatureGrant[]
  baselined: string[]
  ledger: DefaultRoleFeaturesLedger
  changed: boolean
}

type ModuleWithRoleFeatures = Pick<Module, 'id' | 'setup'>

function uniqueFeatures(features: readonly unknown[]): string[] {
  return Array.from(new Set(features.filter((feature): feature is string => typeof feature === 'string' && feature.length > 0)))
}

function declaredRoleFeatures(moduleEntry: ModuleWithRoleFeatures): Map<string, string[]> {
  const declared = new Map<string, string[]>()
  const roleFeatures = moduleEntry.setup?.defaultRoleFeatures
  if (!roleFeatures) return declared
  for (const [roleName, features] of Object.entries(roleFeatures)) {
    if (!Array.isArray(features)) continue
    const unique = uniqueFeatures(features)
    if (unique.length > 0) declared.set(roleName, unique)
  }
  return declared
}

export function parseDefaultRoleFeaturesLedger(value: unknown): DefaultRoleFeaturesLedger {
  const parsed = ledgerSchema.safeParse(value)
  return parsed.success ? parsed.data : {}
}

export function collectDeclaredRoleNames(modules: readonly ModuleWithRoleFeatures[]): string[] {
  const names = new Set<string>()
  for (const moduleEntry of modules) {
    for (const roleName of declaredRoleFeatures(moduleEntry).keys()) names.add(roleName)
  }
  return Array.from(names)
}

export function planModuleRoleFeatureGrants(input: {
  ledger: DefaultRoleFeaturesLedger | null
  modules: readonly ModuleWithRoleFeatures[]
  heldFeaturesByRole: ReadonlyMap<string, readonly string[]>
}): ModuleRoleFeaturePlan {
  const isBaselineRun = input.ledger === null
  const ledger: DefaultRoleFeaturesLedger = {}
  for (const [moduleId, roles] of Object.entries(input.ledger ?? {})) {
    ledger[moduleId] = Object.fromEntries(Object.entries(roles).map(([roleName, features]) => [roleName, [...features]]))
  }
  const grants: ModuleRoleFeatureGrant[] = []
  const baselined: string[] = []
  let changed = isBaselineRun
  const heldByAnyRole = Array.from(input.heldFeaturesByRole.values()).flat()

  for (const moduleEntry of input.modules) {
    const declared = declaredRoleFeatures(moduleEntry)
    if (declared.size === 0) continue
    const existingRoles = Array.from(declared.entries()).filter(([roleName]) => input.heldFeaturesByRole.has(roleName))
    const recorded = ledger[moduleEntry.id]

    if (!recorded) {
      const alreadyInUse = isBaselineRun && Array.from(declared.values())
        .flat()
        .some((feature) => hasFeature(heldByAnyRole, feature))
      const entry: Record<string, string[]> = {}
      for (const [roleName, features] of existingRoles) {
        entry[roleName] = [...features]
        if (alreadyInUse) continue
        const held = input.heldFeaturesByRole.get(roleName) ?? []
        const missing = features.filter((feature) => !hasFeature(held, feature))
        if (missing.length > 0) grants.push({ moduleId: moduleEntry.id, roleName, features: missing })
      }
      if (alreadyInUse) baselined.push(moduleEntry.id)
      ledger[moduleEntry.id] = entry
      changed = true
      continue
    }

    for (const [roleName, features] of existingRoles) {
      const recordedFeatures = recorded[roleName] ?? []
      const added = features.filter((feature) => !recordedFeatures.includes(feature))
      if (added.length === 0) continue
      const held = input.heldFeaturesByRole.get(roleName) ?? []
      const missing = added.filter((feature) => !hasFeature(held, feature))
      if (missing.length > 0) grants.push({ moduleId: moduleEntry.id, roleName, features: missing })
      recorded[roleName] = [...recordedFeatures, ...added]
      changed = true
    }
  }

  return { grants, baselined, ledger, changed }
}

export type DefaultRoleFeaturesLedgerStore = {
  getRecord(
    moduleId: string,
    name: string,
    scope?: { tenantId?: string | null; organizationId?: string | null },
  ): Promise<{ value: unknown; source?: string } | null>
  setValue(
    moduleId: string,
    name: string,
    value: unknown,
    scope?: { tenantId?: string | null; organizationId?: string | null },
  ): Promise<unknown>
}

function isLedgerStore(value: unknown): value is DefaultRoleFeaturesLedgerStore {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<DefaultRoleFeaturesLedgerStore>
  return typeof candidate.getRecord === 'function' && typeof candidate.setValue === 'function'
}

async function loadLedger(store: DefaultRoleFeaturesLedgerStore, tenantId: string): Promise<unknown> {
  const record = await store.getRecord(
    DEFAULT_ROLE_FEATURES_LEDGER_MODULE_ID,
    DEFAULT_ROLE_FEATURES_LEDGER_NAME,
    { tenantId, organizationId: null },
  )
  if (!record || record.source === 'instance') return null
  return record.value
}

export async function applyNewModuleDefaultRoleFeatures(
  em: EntityManager,
  tenantId: string,
  modules: readonly ModuleWithRoleFeatures[],
  ledgerStore: DefaultRoleFeaturesLedgerStore,
): Promise<ModuleRoleFeatureGrant[]> {
  const roleNames = collectDeclaredRoleNames(modules)
  if (roleNames.length === 0) return []
  const declaredKeys = Array.from(
    new Set(
      roleNames
        .map((roleName) => normalizeSeededRoleKey(roleName))
        .filter((key): key is string => Boolean(key)),
    ),
  )
  if (declaredKeys.length === 0) return []
  const declaredKeySet = new Set(declaredKeys)
  const roles = await findWithDecryption(
    em,
    Role,
    { tenantId, seededKey: { $in: declaredKeys }, deletedAt: null },
    {},
    { tenantId, organizationId: null },
  )
  const rolesByKey = new Map<string, Role>()
  for (const role of roles) {
    const key = normalizeSeededRoleKey(role.seededKey)
    if (key && declaredKeySet.has(key) && !rolesByKey.has(key)) {
      rolesByKey.set(key, role)
    }
  }
  const rolesByName = new Map<string, Role>()
  for (const roleName of roleNames) {
    const key = normalizeSeededRoleKey(roleName)
    const matched = key ? rolesByKey.get(key) : undefined
    if (matched && !rolesByName.has(roleName)) rolesByName.set(roleName, matched)
  }
  const roleList = Array.from(new Set(rolesByName.values()))
  const acls = roleList.length > 0
    ? await findWithDecryption(
        em,
        RoleAcl,
        { role: { $in: roleList }, tenantId, deletedAt: null },
        {},
        { tenantId, organizationId: null },
      )
    : []
  const aclByRoleId = new Map<string, RoleAcl>()
  for (const acl of acls) {
    const roleId = String(acl.role?.id ?? '')
    if (roleId && !aclByRoleId.has(roleId)) aclByRoleId.set(roleId, acl)
  }
  const heldFeaturesByRole = new Map<string, string[]>()
  for (const [roleName, role] of rolesByName) {
    const acl = aclByRoleId.get(String(role.id))
    heldFeaturesByRole.set(roleName, Array.isArray(acl?.featuresJson) ? [...acl.featuresJson] : [])
  }

  const storedLedger = await loadLedger(ledgerStore, tenantId)
  const plan = planModuleRoleFeatureGrants({
    ledger: storedLedger !== null && storedLedger !== undefined ? parseDefaultRoleFeaturesLedger(storedLedger) : null,
    modules,
    heldFeaturesByRole,
  })

  for (const grant of plan.grants) {
    const role = rolesByName.get(grant.roleName)
    if (!role) continue
    await ensureRoleAclFor(em, role, tenantId, grant.features)
    logger.info('Granted new module default role features', {
      tenantId,
      module: grant.moduleId,
      role: grant.roleName,
      features: grant.features,
    })
  }
  if (plan.baselined.length > 0) {
    logger.debug('Recorded modules already in use without granting', { tenantId, modules: plan.baselined })
  }

  if (plan.changed) {
    await ledgerStore.setValue(
      DEFAULT_ROLE_FEATURES_LEDGER_MODULE_ID,
      DEFAULT_ROLE_FEATURES_LEDGER_NAME,
      plan.ledger,
      { tenantId, organizationId: null },
    )
  }
  return plan.grants
}

type TenantCacheInvalidator = { invalidateTenantCache?: (tenantId: string) => Promise<void> }
type TagDeletingCache = { deleteByTags?: (tags: string[]) => Promise<unknown> }

function resolveOptional<T>(resolve: (name: string) => unknown, name: string): T | null {
  try {
    return (resolve(name) as T | undefined) ?? null
  } catch {
    return null
  }
}

async function invalidateTenantRbacCaches(resolve: (name: string) => unknown, tenantId: string): Promise<void> {
  const rbacService = resolveOptional<TenantCacheInvalidator>(resolve, 'rbacService')
  if (typeof rbacService?.invalidateTenantCache === 'function') {
    try {
      await rbacService.invalidateTenantCache(tenantId)
    } catch (error) {
      logger.warn('Failed to invalidate RBAC cache after granting module role features', { tenantId, err: error })
    }
  }
  const cache = resolveOptional<TagDeletingCache>(resolve, 'cache')
  if (typeof cache?.deleteByTags === 'function') {
    try {
      await cache.deleteByTags([`rbac:tenant:${tenantId}`])
    } catch (error) {
      logger.warn('Failed to invalidate navigation cache after granting module role features', { tenantId, err: error })
    }
  }
}

export type ModuleRoleFeatureLedgerRunResult = {
  tenants: number
  grants: number
  failedTenants: string[]
}

function resolveLedgerStore(resolve: (name: string) => unknown): DefaultRoleFeaturesLedgerStore | null {
  let service: unknown
  try {
    service = resolve('moduleConfigService')
  } catch {
    return null
  }
  return isLedgerStore(service) ? service : null
}

export async function applyNewModuleDefaultRoleFeaturesForAllTenants(input: {
  em: EntityManager
  resolve: (name: string) => unknown
  modules: readonly ModuleWithRoleFeatures[]
}): Promise<ModuleRoleFeatureLedgerRunResult> {
  const tenants = await input.em.find(Tenant, { deletedAt: null })
  const result: ModuleRoleFeatureLedgerRunResult = { tenants: tenants.length, grants: 0, failedTenants: [] }
  const ledgerStore = resolveLedgerStore(input.resolve)
  if (!ledgerStore) {
    logger.warn('Module config service is unavailable; skipped granting new module default role features')
    return result
  }
  for (const tenant of tenants) {
    const tenantId = String(tenant.id)
    try {
      const grants = await applyNewModuleDefaultRoleFeatures(input.em.fork(), tenantId, input.modules, ledgerStore)
      result.grants += grants.length
      if (grants.length > 0) await invalidateTenantRbacCaches(input.resolve, tenantId)
    } catch (error) {
      result.failedTenants.push(tenantId)
      logger.warn('Failed to apply new module default role features for tenant', { tenantId, err: error })
      getTelemetryRuntime()?.reportError(error, {
        module: 'auth',
        code: 'auth.module_role_feature_ledger_tenant_failed',
        attributes: { tenantId },
      })
    }
  }
  if (result.tenants > 0) {
    logger.info('Processed module default role feature ledger', {
      tenants: result.tenants,
      grants: result.grants,
      failed: result.failedTenants.length,
    })
  }
  return result
}

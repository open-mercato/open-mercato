import { asFunction } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { OrganizationHierarchyService } from '@open-mercato/shared/lib/auth/principal-service'
import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  createRbacFallbackCache,
  isRbacDefaultCacheEnabled,
} from '@open-mercato/core/modules/auth/services/rbacDefaultCache'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { EnterpriseRbacService } from './services/enterpriseRbacService'
import { AccessScopeGrantSync } from './services/accessScopeGrantSync'
import { createAccessScopeHelper } from './services/accessScopeHelper'
import { createAccessScopeQueryHook, type RowAccessRbac } from './services/accessScopeQueryHook'
import { createVisibilityPolicyLoader } from './services/visibilityPolicies'
import { createAccessScopeFieldHook, type AccessScopeFieldAccessHook, type FieldAccessRbac } from './services/accessScopeFieldHook'
import { createFieldPolicyLoader } from './services/fieldPolicies'
import { fieldFeatureCatalogProvider } from './services/fieldFeatureCatalog'
import { registerAclFeatureCatalogProvider } from '@open-mercato/shared/lib/auth/featureCatalog'
import { registerActionLogRedactor } from '@open-mercato/core/modules/audit_logs/lib/actionLogRedaction'
import { actionLogFieldRedactor } from './services/actionLogFieldRedactor'
import { createWritableIdsResolver, defaultLoadFieldWriteTargets } from './services/fieldWrites'
import { createReportingReachLoader, type ReportingCapsConfigService } from './services/reportingLines'
import { AccessScopeReportingLineSync } from './services/accessScopeReportingLineSync'
import {
  ACCESS_SCOPE_FIELD_HOOK_DI_KEY,
  ACCESS_SCOPE_QUERY_HOOK_DI_KEY,
  createRecordReadGuard,
  type AccessScopeQueryHook,
} from '@open-mercato/shared/lib/access'
import { resolveRegisteredEntityTableName } from '@open-mercato/shared/lib/query/engine'
import { tableHasColumn } from './lib/tableColumns'

const logger = createLogger('access_scopes.di')

let previousRegistrationChecked = false

function resolveOptional<Service>(container: AppContainer, name: string): Service | undefined {
  try {
    return container.hasRegistration(name) ? container.resolve<Service>(name) : undefined
  } catch {
    return undefined
  }
}

function resolveOrganizationHierarchyService(container: AppContainer): OrganizationHierarchyService | undefined {
  const candidate = resolveOptional<OrganizationHierarchyService>(container, 'organizationHierarchyService')
  return typeof candidate?.resolveAncestorIds === 'function' ? candidate : undefined
}

export function isDefaultRbacService(candidate: unknown): boolean {
  return candidate instanceof RbacService && Object.getPrototypeOf(candidate) === RbacService.prototype
}

type AccessScopeCacheOwner = {
  invalidateAccessScopeCache?: (input: { userId?: string | null; tenantId?: string | null }) => Promise<void>
  invalidateUserCache?: (userId: string, tenantId?: string | null) => Promise<void>
}

export function createAccessScopeGrantSync(scope: AppContainer): AccessScopeGrantSync {
  return new AccessScopeGrantSync(scope.resolve<EntityManager>('em'), async (input) => {
    const rbacService = tryResolve<AccessScopeCacheOwner>(scope, 'rbacService')
    if (typeof rbacService?.invalidateAccessScopeCache === 'function') {
      await rbacService.invalidateAccessScopeCache(input)
    }
    if (typeof rbacService?.invalidateUserCache === 'function') {
      await rbacService.invalidateUserCache(input.userId, input.tenantId)
    }
  })
}

export function createAccessScopeFieldHookForScope(scope: AppContainer): AccessScopeFieldAccessHook {
  return createAccessScopeFieldHook({
    resolveRbac: () => tryResolve<FieldAccessRbac>(scope, 'rbacService'),
    resolveWritableIds: createWritableIdsResolver(scope),
    canReadRecord: (entityId, subject, recordId) => createRecordReadGuard(scope, subject).canRead(entityId, recordId),
    loadWriteTargets: (query) => defaultLoadFieldWriteTargets(scope, query),
    loadPolicies: createFieldPolicyLoader({
      resolveEm: () => tryResolve<EntityManager>(scope, 'em'),
      resolveCache: () => resolveOptional<CacheStrategy>(scope, 'cache'),
    }),
  })
}

export function createAccessScopeQueryHookForScope(scope: AppContainer): AccessScopeQueryHook {
  const fieldPolicyLoader = createFieldPolicyLoader({
    resolveEm: () => tryResolve<EntityManager>(scope, 'em'),
    resolveCache: () => resolveOptional<CacheStrategy>(scope, 'cache'),
  })
  const indexFields = createAccessScopeFieldHook({ resolveRbac: () => null, loadPolicies: fieldPolicyLoader })
  return createAccessScopeQueryHook({
    resolveExcludedIndexFields: (entityId, tenantId) => indexFields.excludedIndexFields(entityId, tenantId),
    resolveRbac: () => tryResolve<RowAccessRbac>(scope, 'rbacService'),
    resolveCache: () => resolveOptional<CacheStrategy>(scope, 'cache'),
    resolvePolicy: createVisibilityPolicyLoader({
      resolveEm: () => tryResolve<EntityManager>(scope, 'em'),
      resolveCache: () => resolveOptional<CacheStrategy>(scope, 'cache'),
    }),
    resolveReportingReach: createReportingReachLoader({
      resolveEm: () => tryResolve<EntityManager>(scope, 'em'),
      resolveConfig: () => tryResolve<ReportingCapsConfigService>(scope, 'moduleConfigService'),
      resolveCache: () => resolveOptional<CacheStrategy>(scope, 'cache'),
    }),
    resolveTable: (entityId) => resolveRegisteredEntityTableName(tryResolve<EntityManager>(scope, 'em'), entityId),
    tableHasColumn: (table, column) => {
      const em = tryResolve<EntityManager>(scope, 'em')
      return em ? tableHasColumn(em, table, column) : false
    },
  })
}

export function register(container: AppContainer) {
  const previous = container.registrations.rbacService
  container.register({
    rbacService: asScopedService((scope) => (asFunction(function enterpriseRbacServiceFactory(cradle: { em: EntityManager }) {
      if (previous && !previousRegistrationChecked) {
        previousRegistrationChecked = true
        const current = previous.resolve(scope)
        if (!isDefaultRbacService(current)) {
          logger.warn('rbacService was already overridden; access_scopes replaces it with EnterpriseRbacService', {
            previous: (current as { constructor?: { name?: string } } | null)?.constructor?.name ?? typeof current,
          })
        }
      }
      const configuredCache = resolveOptional<CacheStrategy>(scope, 'cache')
      return new EnterpriseRbacService(
        cradle.em,
        configuredCache ?? (isRbacDefaultCacheEnabled() ? createRbacFallbackCache() : undefined),
        resolveOrganizationHierarchyService(scope),
      )
    }).scoped().proxy()).resolve(scope)),
    accessScopeGrantSync: asScopedService(createAccessScopeGrantSync),
    accessScopeReportingLineSync: asScopedService((scope) => new AccessScopeReportingLineSync(scope)),
    accessScope: asScopedService(createAccessScopeHelper),
    [ACCESS_SCOPE_QUERY_HOOK_DI_KEY]: asScopedService(createAccessScopeQueryHookForScope),
    [ACCESS_SCOPE_FIELD_HOOK_DI_KEY]: asScopedService(createAccessScopeFieldHookForScope),
  })
  registerAclFeatureCatalogProvider(container, fieldFeatureCatalogProvider)
  registerActionLogRedactor(container, actionLogFieldRedactor)
}

defineProcessDiRegistrar(register)

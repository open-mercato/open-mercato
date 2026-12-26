import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { asClass, asFunction, asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import {
  databaseUsageRetentionProviderKey,
  type ModuleRetentionPolicyProvider,
} from '@open-mercato/shared/lib/db/retentionProvider'
import { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import {
  CustomerSessionService,
  resolveCustomerSessionRetentionConfig,
} from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { CustomerTokenService } from '@open-mercato/core/modules/customer_accounts/services/customerTokenService'
import { customerPortalAccessKey, type CustomerPortalAccess } from '@open-mercato/core/helpers/customerPortalAccess'
import { CustomerRbacService } from '@open-mercato/core/modules/customer_accounts/services/customerRbacService'
import { CustomerInvitationService } from '@open-mercato/core/modules/customer_accounts/services/customerInvitationService'
import { DomainMappingService } from '@open-mercato/core/modules/customer_accounts/services/domainMappingService'
import type { CacheStrategy } from '@open-mercato/cache'
import { createCustomerAccountsPrivacyHandler } from './lib/privacy'

type DomainCacheService = {
  get: (key: string, options?: unknown) => Promise<unknown>
  set: (key: string, value: unknown, options?: { ttl?: number; tags?: string[] }) => Promise<void>
  deleteByTags: (tags: string[]) => Promise<number>
}

function isDomainCacheService(candidate: unknown): candidate is DomainCacheService {
  if (!candidate || typeof candidate !== 'object') return false
  const c = candidate as Record<string, unknown>
  return typeof c.get === 'function' && typeof c.set === 'function' && typeof c.deleteByTags === 'function'
}

export function createCustomerAccountsRetentionProvider(
  env: Record<string, string | undefined> = process.env,
): ModuleRetentionPolicyProvider {
  return {
    moduleId: 'customer_accounts',
    resolvePolicy({ canonicalEntityId }) {
      if (canonicalEntityId !== 'customer_accounts.CustomerUserSession') return null
      const config = resolveCustomerSessionRetentionConfig(env)
      return {
        status: 'active',
        moduleId: 'customer_accounts',
        canonicalEntityId,
        triggerKind: 'scheduled_worker',
        policySourceKey: 'database_usage.retention.portalSession.source',
        summaryKey: 'database_usage.retention.portalSession.summary',
        guidanceKeys: [
          'database_usage.retention.portalSession.guidanceWorker',
          'database_usage.retention.guidance.spaceReuse',
        ],
        effectiveRules: [
          {
            labelKey: 'database_usage.retention.portalSession.ruleTtlLabel',
            valueKey: 'database_usage.retention.portalSession.ruleTtlValue',
            valueParams: { days: config.sessionTtlDays },
          },
          {
            labelKey: 'database_usage.retention.portalSession.ruleCapLabel',
            valueKey: 'database_usage.retention.portalSession.ruleCapValue',
            valueParams: { count: config.maxSessionsPerUser },
          },
          {
            labelKey: 'database_usage.retention.portalSession.ruleScheduleLabel',
            valueKey: 'database_usage.retention.portalSession.ruleScheduleUnverified',
          },
        ],
      }
    },
  }
}

export function register(container: AppContainer) {
  container.register({ customerUserService: asClass(CustomerUserService).scoped() })
  container.register({ customerSessionService: asClass(CustomerSessionService).scoped() })
  container.register({ customerTokenService: asClass(CustomerTokenService).scoped() })
  container.register({ customerRbacService: asClass(CustomerRbacService).scoped() })
  container.register({ customerInvitationService: asClass(CustomerInvitationService).scoped() })
  container.register({
    [customerPortalAccessKey]: asScopedService<CustomerPortalAccess>((scope) => async (request) => {
      const { getCustomerAuthFromRequest, requireCustomerFeature } = await import('./lib/customerAuth')
      const auth = await getCustomerAuthFromRequest(request)
      if (!auth) return null
      return {
        auth,
        requireFeatures: (features) => requireCustomerFeature(
          auth, features, scope.resolve<CustomerRbacService>('customerRbacService'),
        ),
      }
    }),
    customerAccountsPrivacyHandler: asScopedService((scope) => {
      const em = scope.resolve<EntityManager>('em')
      const customerUserService = scope.hasRegistration('customerUserService')
        ? scope.resolve<CustomerUserService>('customerUserService')
        : null
      const customerSessionService = scope.hasRegistration('customerSessionService')
        ? scope.resolve<CustomerSessionService>('customerSessionService')
        : null
      const cache = scope.hasRegistration('cache') ? scope.resolve<CacheStrategy>('cache') : null
      return createCustomerAccountsPrivacyHandler(em, {
        customerUserService,
        customerSessionService,
        cache,
      })
    }),
  })
  container.register({
    [databaseUsageRetentionProviderKey('customer_accounts')]: asValue(
      createCustomerAccountsRetentionProvider(),
    ),
  })
  container.register({
    domainMappingService: asScopedService((container) => (asFunction(
      function domainMappingServiceFactory(cradle: { em: EntityManager }) {
        // Resolve the cache lazily so registrations from `bootstrap(container)` (which runs after
        // module DI registrars) are visible. Awilix CLASSIC mode would fail to resolve a
        // destructured `cache` param if the key is not yet registered; using `hasRegistration`
        // keeps construction safe for CLI/test contexts where `cache` may never be wired.
        let cacheService: DomainCacheService | undefined
        try {
          if (container.hasRegistration('cache')) {
            const candidate = container.resolve('cache')
            if (isDomainCacheService(candidate)) cacheService = candidate
          }
        } catch {
          cacheService = undefined
        }
        return new DomainMappingService(cradle.em, cacheService ? { cacheService } : undefined)
      },
    ).scoped().proxy()).resolve(container)),
  })
}

defineProcessDiRegistrar(register)

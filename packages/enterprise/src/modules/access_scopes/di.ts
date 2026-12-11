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
import { EnterpriseRbacService } from './services/enterpriseRbacService'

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
        scope,
      )
    }).scoped().proxy()).resolve(scope)),
  })
}

defineProcessDiRegistrar(register)

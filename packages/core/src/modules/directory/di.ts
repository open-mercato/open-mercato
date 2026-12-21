import { asClass, asFunction, asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { DefaultOrganizationScopeService } from './services/organizationScopeService'
import { DefaultOrganizationHierarchyService } from './services/organizationHierarchyService'
import { isCurrentOrganizationBrandingLogo } from './lib/branding-logo-access'

type OrganizationScopeRbac = ConstructorParameters<typeof DefaultOrganizationScopeService>[1]

export function register(container: AppContainer) {
  container.register({
    organizationHierarchyService: asClass(DefaultOrganizationHierarchyService).scoped(),
    organizationScopeService: asFunction((cradle: { em: EntityManager; rbacService: OrganizationScopeRbac }) =>
      new DefaultOrganizationScopeService(cradle.em, cradle.rbacService, container),
    )
      .scoped()
      .proxy(),
    attachmentOrganizationBrandingLogoChecker: asValue(isCurrentOrganizationBrandingLogo),
  })
}

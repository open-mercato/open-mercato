import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { asClass, asFunction, asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { DefaultOrganizationScopeService } from './services/organizationScopeService'
import { DefaultOrganizationHierarchyService } from './services/organizationHierarchyService'
import { createLegalEntityService } from './lib/legalEntity'
import { isCurrentOrganizationBrandingLogo } from './lib/branding-logo-access'
import { ORGANIZATION_BRANDING_LOGO_CHECKER_KEY } from '@open-mercato/core/modules/attachments'

type OrganizationScopeRbac = ConstructorParameters<typeof DefaultOrganizationScopeService>[1]

export function register(container: AppContainer) {
  container.register({
    organizationHierarchyService: asClass(DefaultOrganizationHierarchyService).scoped(),
    organizationScopeService: asScopedService((container) => (asFunction((cradle: { em: EntityManager; rbacService: OrganizationScopeRbac }) =>
      new DefaultOrganizationScopeService(cradle.em, cradle.rbacService, container),
    )
      .scoped()
      .proxy()).resolve(container)),
    legalEntityService: asScopedService(createLegalEntityService),
    [ORGANIZATION_BRANDING_LOGO_CHECKER_KEY]: asValue(isCurrentOrganizationBrandingLogo),
  })
}

defineProcessDiRegistrar(register)

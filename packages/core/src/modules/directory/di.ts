<<<<<<< HEAD
import { asClass, asFunction } from 'awilix'
=======
import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { asClass, asFunction, asValue } from 'awilix'
>>>>>>> 0de4fb2e2d (fix(security): patch open dependency advisories and enforce attachment parent-entity authorization (#11942))
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { DefaultOrganizationScopeService } from './services/organizationScopeService'
import { DefaultOrganizationHierarchyService } from './services/organizationHierarchyService'
<<<<<<< HEAD
=======
import { createLegalEntityService } from './lib/legalEntity'
import { isCurrentOrganizationBrandingLogo } from './lib/branding-logo-access'
>>>>>>> 0de4fb2e2d (fix(security): patch open dependency advisories and enforce attachment parent-entity authorization (#11942))

type OrganizationScopeRbac = ConstructorParameters<typeof DefaultOrganizationScopeService>[1]

export function register(container: AppContainer) {
  container.register({
    organizationHierarchyService: asClass(DefaultOrganizationHierarchyService).scoped(),
    organizationScopeService: asFunction((cradle: { em: EntityManager; rbacService: OrganizationScopeRbac }) =>
      new DefaultOrganizationScopeService(cradle.em, cradle.rbacService, container),
    )
      .scoped()
<<<<<<< HEAD
      .proxy(),
=======
      .proxy()).resolve(container)),
    legalEntityService: asScopedService(createLegalEntityService),
    attachmentOrganizationBrandingLogoChecker: asValue(isCurrentOrganizationBrandingLogo),
>>>>>>> 0de4fb2e2d (fix(security): patch open dependency advisories and enforce attachment parent-entity authorization (#11942))
  })
}

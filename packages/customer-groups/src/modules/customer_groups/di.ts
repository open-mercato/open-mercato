import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { registerCustomerGroupMergeParticipant } from './lib/customer-merge-participant'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { asFunction, asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { BaseCurrencyService } from '@open-mercato/core/modules/currencies/services/baseCurrencyService'
import type { ModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import { createCustomerGroupsService, type CustomerGroupsService } from './services/customerGroupsService'
import { createCustomerCreditService, type CustomerCreditServiceFactory } from './services/customerCreditService'
import {
  createCustomerPurchaseApprovalService,
  type CustomerPurchaseApprovalServiceDeps,
  type CustomerPurchaseApprovalServiceFactory,
} from './services/customerPurchaseApprovalService'
import type { PortalApprovalRbac } from './lib/approvalPortalAudience'
import { createPurchaseApprovalPrivacyHandler } from './lib/approvalPrivacy'
import { createCustomerGroupsPrivacyHandler } from './lib/privacy'
import { createCreditPrivacyHandler } from './lib/actorPrivacy'
import { CustomerGroup, CustomerGroupMembership } from './data/entities'

function approvalServiceDeps(scope: AppContainer): CustomerPurchaseApprovalServiceDeps {
  return {
    customerGroupsService: scope.resolve<CustomerGroupsService>('customerGroupsService'),
    moduleConfigService: tryResolve<ModuleConfigService>(scope, 'moduleConfigService') ?? null,
    customerRbacService: tryResolve<PortalApprovalRbac>(scope, 'customerRbacService') ?? null,
  }
}

type AppCradle = AppContainer['cradle'] & {
  em: EntityManager
  optionalBaseCurrencyService: BaseCurrencyService | null
}

registerCustomerGroupMergeParticipant()

export function register(container: AppContainer) {
  container.register({
    // D-R5-37: `currencies` is a soft peer (not in `index.ts`'s `requires`). The injector
    // runs against the resolving (request) scope: an unregistered `baseCurrencyService`
    // resolves to `null` and skips the base-currency fallback of `resolveTerms`, while a
    // registered one that fails to construct propagates its error.
    customerGroupsService: asFunction((cradle: AppCradle) =>
      createCustomerGroupsService(cradle.em, cradle.optionalBaseCurrencyService),
    )
      .scoped()
      .proxy()
      .inject((scope) => ({
        optionalBaseCurrencyService: tryResolve<BaseCurrencyService>(scope, 'baseCurrencyService') ?? null,
      })),
    // Spec §6: credit has its own keys (G26). Both are scoped and take the resolving scope's
    // `customerGroupsService`, so an `entry.overrides.di` override and the D-R5-37 fallback
    // apply. A caller that holds a transactional `em` builds the service with the factory.
    customerCreditService: asScopedService((scope) =>
      createCustomerCreditService(
        scope.resolve<EntityManager>('em'),
        scope.resolve<CustomerGroupsService>('customerGroupsService'),
      ),
    ),
    customerCreditServiceFactory: asScopedService((scope): CustomerCreditServiceFactory => {
      const customerGroupsService = scope.resolve<CustomerGroupsService>('customerGroupsService')
      return (em: EntityManager) => createCustomerCreditService(em, customerGroupsService)
    }),
    // Spec §6: approvals have their own keys too (G26). `moduleConfigService` and
    // `customerRbacService` are soft peers: without them the expiry is 14 days and the portal
    // audience is the requester alone.
    customerPurchaseApprovalService: asScopedService((scope) =>
      createCustomerPurchaseApprovalService(scope.resolve<EntityManager>('em'), approvalServiceDeps(scope)),
    ),
    customerPurchaseApprovalServiceFactory: asScopedService((scope): CustomerPurchaseApprovalServiceFactory => {
      const deps = approvalServiceDeps(scope)
      return (em: EntityManager) => createCustomerPurchaseApprovalService(em, deps)
    }),
    customerPurchaseApprovalPrivacyHandler: asScopedService((scope) =>
      createPurchaseApprovalPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
    customerCreditPrivacyHandler: asScopedService((scope) =>
      createCreditPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
    customerGroupsPrivacyHandler: asScopedService((scope) =>
      createCustomerGroupsPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
    CustomerGroup: asValue(CustomerGroup),
    CustomerGroupMembership: asValue(CustomerGroupMembership),
  })
}

defineProcessDiRegistrar(register)

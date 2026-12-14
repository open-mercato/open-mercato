import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { registerCustomerGroupMergeParticipant } from './lib/customer-merge-participant'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { asFunction, asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { BaseCurrencyService } from '@open-mercato/core/modules/currencies/services/baseCurrencyService'
import { createCustomerGroupsService } from './services/customerGroupsService'
import { createCustomerGroupsPrivacyHandler } from './lib/privacy'
import { createCreditPrivacyHandler } from './lib/actorPrivacy'
import { CustomerGroup, CustomerGroupMembership } from './data/entities'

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

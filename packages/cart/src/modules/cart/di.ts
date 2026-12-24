import { asValue } from 'awilix'
import { registerCartCustomerMergeParticipant } from './lib/customer-merge-participant'
import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { CartServiceImpl } from './lib/cartService'
import { createCartPrivacyHandler } from './lib/privacy'
import { defaultCartQuoteConversionApprovalPolicy } from './lib/approvalLifecycle'

export function register(container: AppContainer): void {
  container.register({
    cartService: asScopedService((scope) => new CartServiceImpl(scope)),
    cartPrivacyHandler: asScopedService((scope) =>
      createCartPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
    cartQuoteConversionApprovalPolicy: asValue(defaultCartQuoteConversionApprovalPolicy),
  })
}

export default { register }

defineProcessDiRegistrar(register)

registerCartCustomerMergeParticipant()

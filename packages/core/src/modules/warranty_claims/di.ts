import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { registerWarrantyCustomerMergeParticipant } from './lib/customer-merge-participant'
import { asFunction, asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { WarrantyClaimNumberGenerator } from './services/claimNumberGenerator'
import { createWarrantyAdjudicationEvaluator } from './services/adjudicationEvaluator'
import { createWarrantyEntitlementResolver } from './services/entitlementResolver'
import { createWarrantyReturnLabelProvider } from './services/returnLabelProvider'
import {
  createWarrantyClaimsPrivacyHandler,
  type WarrantyClaimsPrivacyAttachmentServiceLike,
} from './lib/privacy'
import {
  WarrantyClaim,
  WarrantyClaimEvent,
  WarrantyClaimLine,
  WarrantyClaimSequence,
} from './data/entities'

type AppCradle = AppContainer['cradle'] & {
  em: EntityManager
}

registerWarrantyCustomerMergeParticipant()

export function register(container: AppContainer) {
  container.register({
    warrantyClaimNumberGenerator: asFunction(({ em }: AppCradle) => {
      return new WarrantyClaimNumberGenerator(em)
    })
      .scoped()
      .proxy(),
    warrantyEntitlementResolver: asFunction(() => createWarrantyEntitlementResolver()).scoped(),
    warrantyReturnLabelProvider: asFunction(() => createWarrantyReturnLabelProvider()).scoped(),
    warrantyAdjudicationEvaluator: asFunction(() => createWarrantyAdjudicationEvaluator()).scoped(),
    warrantyClaimsPrivacyHandler: asScopedService((scope) =>
      createWarrantyClaimsPrivacyHandler({
        em: scope.resolve<EntityManager>('em'),
        attachmentService:
          scope.resolve<WarrantyClaimsPrivacyAttachmentServiceLike>('attachmentService', { allowUnregistered: true }) ??
          null,
      }),
    ),
    WarrantyClaim: asValue(WarrantyClaim),
    WarrantyClaimLine: asValue(WarrantyClaimLine),
    WarrantyClaimEvent: asValue(WarrantyClaimEvent),
    WarrantyClaimSequence: asValue(WarrantyClaimSequence),
  })
}

defineProcessDiRegistrar(register)

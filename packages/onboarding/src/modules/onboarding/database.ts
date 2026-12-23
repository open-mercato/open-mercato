import { databaseJobTenantContext, type DatabaseModuleDeclarations } from '@open-mercato/shared/lib/db/declarations'
import { isOnboardingSignupEmailJobPayload, ONBOARDING_SIGNUP_EMAIL_QUEUE } from './lib/signup-email-queue'

export const databaseDeclarations: DatabaseModuleDeclarations = {
  tableClassification: 'identity',
  jobProviders: [{
    matches: ({ queue, workerIds }) => queue === ONBOARDING_SIGNUP_EMAIL_QUEUE
      && workerIds.length === 1 && workerIds[0] === 'onboarding:signup-email-delivery',
    resolve: async ({ payload, metadata }) => {
      if (!isOnboardingSignupEmailJobPayload(payload)) {
        throw new Error('[internal] Invalid onboarding signup email job')
      }
      if (payload.kind === 'existing-account-notice' && payload.tenantId !== null) {
        const context = databaseJobTenantContext(payload.tenantId, ONBOARDING_SIGNUP_EMAIL_QUEUE)
        if (metadata?.tenantId != null
          && databaseJobTenantContext(metadata.tenantId, ONBOARDING_SIGNUP_EMAIL_QUEUE).tenantId !== context.tenantId) {
          throw new Error('[internal] Conflicting onboarding signup email tenant identities')
        }
        return context
      }
      if (metadata?.tenantId != null || ('tenantId' in payload && payload.tenantId != null)) {
        throw new Error('[internal] Conflicting onboarding signup email tenant identities')
      }
      // Requests before workspace creation and tenantless notices use the same
      // restricted identity context as the onboarding service itself.
      return { kind: 'identity', tenantId: null, source: 'identity', operation: ONBOARDING_SIGNUP_EMAIL_QUEUE }
    },
  }],
}

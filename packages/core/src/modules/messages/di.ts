import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { createMessageAuditRedactionProvider } from './lib/auditRedaction'
import { registerMessageDealMergeParticipant } from './lib/deal-merge-participant'

registerMessageDealMergeParticipant()

export function register(container: AppContainer) {
  container.register({
    'actionLogRedactionProvider.messages': asScopedService(createMessageAuditRedactionProvider),
  })
}

defineProcessDiRegistrar(register)

import { asFunction } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { createMessageAuditRedactionProvider } from './lib/auditRedaction'

export function register(container: AppContainer) {
  container.register({
    'actionLogRedactionProvider.messages': asFunction(() => createMessageAuditRedactionProvider(container)).scoped(),
  })
}

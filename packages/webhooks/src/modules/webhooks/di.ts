import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { resolveInboundEventPayload } from './lib/inbound-event-payload'

export function register(container: AppContainer) {
  container.register({
    webhooksInboundEventPayload: asScopedService((scope) =>
      resolveInboundEventPayload.bind(null, () => scope.resolve<EntityManager>('em')),
    ),
  })
}

defineProcessDiRegistrar(register)

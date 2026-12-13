import type { EntityManager } from '@mikro-orm/postgresql'
import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { asValue } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { PhoneCall, PhoneCallParticipant } from './data/entities'
import { createPhoneCallsPrivacyHandler } from './lib/privacy'

export function register(container: AppContainer) {
  container.register({
    PhoneCall: asValue(PhoneCall),
    PhoneCallParticipant: asValue(PhoneCallParticipant),
    phoneCallsPrivacyHandler: asScopedService((scope) =>
      createPhoneCallsPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
  })
}

defineProcessDiRegistrar(register)

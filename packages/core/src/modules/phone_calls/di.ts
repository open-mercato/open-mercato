import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { PhoneCall, PhoneCallParticipant, PhoneCallTranscriptVersion } from './data/entities'
import { createPhoneCallsPrivacyHandler } from './lib/privacy'
import { createPhoneCallTranscriptPrivacyHandler } from './lib/transcriptPrivacy'

export function register(container: AppContainer) {
  container.register({
    PhoneCall: asValue(PhoneCall),
    PhoneCallParticipant: asValue(PhoneCallParticipant),
    PhoneCallTranscriptVersion: asValue(PhoneCallTranscriptVersion),
    phoneCallsPrivacyHandler: asScopedService((scope) =>
      createPhoneCallsPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
    phoneCallsTranscriptPrivacyHandler: asScopedService((scope) =>
      createPhoneCallTranscriptPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
  })
}

defineProcessDiRegistrar(register)

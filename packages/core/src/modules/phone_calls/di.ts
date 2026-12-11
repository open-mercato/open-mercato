import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { PhoneCall, PhoneCallParticipant, PhoneCallTranscriptVersion } from './data/entities'
import { createPhoneCallTranscriptPrivacyHandler } from './lib/transcriptPrivacy'

export function register(container: AppContainer) {
  container.register({
    PhoneCall: asValue(PhoneCall),
    PhoneCallParticipant: asValue(PhoneCallParticipant),
    PhoneCallTranscriptVersion: asValue(PhoneCallTranscriptVersion),
    phoneCallsTranscriptPrivacyHandler: asScopedService((scoped) =>
      createPhoneCallTranscriptPrivacyHandler(scoped.resolve<EntityManager>('em')),
    ),
  })
}

defineProcessDiRegistrar(register)

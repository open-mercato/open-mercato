import { defineProcessDiRegistrar, registerProcessActivation } from '@open-mercato/shared/lib/di/process-registrar'
import { asFunction } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { createElevenLabsHealthCheck } from './lib/health'
import { createElevenLabsClientFactory, type ElevenLabsCredentialsStore } from './lib/credentials'
import { isElevenLabsEnterpriseEnabled } from './lib/enterprise'
import { createElevenLabsConversationsPrivacyHandler } from './lib/privacy'
import { ensureElevenLabsRunnerRegistered } from './lib/runtime-runner'

function registerWithActivation(container: AppContainer, activate: (callback: () => void) => void): void {
  if (!isElevenLabsEnterpriseEnabled()) return
  activate(() => {
    ensureElevenLabsRunnerRegistered()
  })
  container.register({
    elevenLabsHealthCheck: asFunction(() => createElevenLabsHealthCheck()).singleton(),
    elevenLabsClientFactory: asFunction(
      ({ integrationCredentialsService }: { integrationCredentialsService: ElevenLabsCredentialsStore }) =>
        createElevenLabsClientFactory({ credentialsService: integrationCredentialsService }),
    ).scoped().proxy(),
    elevenLabsConversationsPrivacyHandler: asFunction(
      ({ em }: { em: EntityManager }) => createElevenLabsConversationsPrivacyHandler(em),
    ).scoped().proxy(),
  })
}

/**
 * DI keys (contract for later phases):
 * - `elevenLabsHealthCheck` — integration health check (`check(credentials, scope)`).
 * - `elevenLabsClientFactory` — `(scope) => Promise<ElevenLabsClient>`; reads credentials on every call.
 * - `elevenLabsConversationsPrivacyHandler` — export/erase of `elevenlabs_conversations` (privacy.ts).
 * Nothing is registered while enterprise modules are disabled, so the module fails closed.
 * Registration also installs the `elevenlabs` runner in the AO runner registry (once per process).
 */
export function register(container: AppContainer): void {
  registerWithActivation(container, (activate) => activate())
}

defineProcessDiRegistrar((container: AppContainer) => {
  registerWithActivation(container, (activate) => registerProcessActivation(container, activate))
}, { legacy: register })

export default register

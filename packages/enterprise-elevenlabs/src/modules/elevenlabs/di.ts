import { asFunction } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { createElevenLabsHealthCheck } from './lib/health'
import { createElevenLabsClientFactory, type ElevenLabsCredentialsStore } from './lib/credentials'
import { isElevenLabsEnterpriseEnabled } from './lib/enterprise'
import { ensureElevenLabsRunnerRegistered } from './lib/runtime-runner'

/**
 * DI keys (contract for later phases):
 * - `elevenLabsHealthCheck` — integration health check (`check(credentials, scope)`).
 * - `elevenLabsClientFactory` — `(scope) => Promise<ElevenLabsClient>`; reads credentials on every call.
 * Nothing is registered while enterprise modules are disabled, so the module fails closed.
 * Registration also installs the `elevenlabs` runner in the AO runner registry (once per process).
 */
export function register(container: AppContainer): void {
  if (!isElevenLabsEnterpriseEnabled()) return
  ensureElevenLabsRunnerRegistered()
  container.register({
    elevenLabsHealthCheck: asFunction(() => createElevenLabsHealthCheck()).singleton(),
    elevenLabsClientFactory: asFunction(
      ({ integrationCredentialsService }: { integrationCredentialsService: ElevenLabsCredentialsStore }) =>
        createElevenLabsClientFactory({ credentialsService: integrationCredentialsService }),
    ).scoped().proxy(),
  })
}

export default register

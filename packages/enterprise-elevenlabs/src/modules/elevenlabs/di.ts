import { asFunction } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { createElevenLabsHealthCheck } from './lib/health'
import { createElevenLabsClientFactory, type ElevenLabsCredentialsStore } from './lib/credentials'
import { isElevenLabsEnterpriseEnabled } from './lib/enterprise'

/**
 * DI keys (contract for later phases):
 * - `elevenLabsHealthCheck` — integration health check (`check(credentials, scope)`).
 * - `elevenLabsClientFactory` — `(scope) => Promise<ElevenLabsClient>`; reads credentials on every call.
 * Nothing is registered while enterprise modules are disabled, so the module fails closed.
 */
export function register(container: AppContainer): void {
  if (!isElevenLabsEnterpriseEnabled()) return
  container.register({
    elevenLabsHealthCheck: asFunction(() => createElevenLabsHealthCheck()).singleton(),
    elevenLabsClientFactory: asFunction(
      ({ integrationCredentialsService }: { integrationCredentialsService: ElevenLabsCredentialsStore }) =>
        createElevenLabsClientFactory({ credentialsService: integrationCredentialsService }),
    ).scoped().proxy(),
  })
}

export default register

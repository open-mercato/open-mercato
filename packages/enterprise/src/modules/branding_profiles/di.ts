import { asFunction } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { createBrandingProfileProvider } from './lib/provider'

export function register(container: AppContainer) {
  container.register({
    tenantBrandingProvider: asFunction((cradle: { em: EntityManager }) =>
      createBrandingProfileProvider({ em: cradle.em }),
    ).scoped().proxy(),
  })
}

defineProcessDiRegistrar(register)

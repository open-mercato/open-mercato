import { asFunction } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { createDataExitPrivacyHandler } from './lib/privacy'

export function register(container: AppContainer) {
  container.register({
    dataExitPrivacyHandler: asFunction(({ em }: { em: EntityManager }) =>
      createDataExitPrivacyHandler(em),
    )
      .scoped()
      .proxy(),
  })
}

defineProcessDiRegistrar(register)

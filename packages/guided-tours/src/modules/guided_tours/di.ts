import { asFunction } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { createGuidedToursPrivacyHandler } from './lib/privacy'

export function register(container: AppContainer) {
  container.register({
    guidedToursPrivacyHandler: asFunction(({ em }: { em: EntityManager }) => createGuidedToursPrivacyHandler(em))
      .scoped()
      .proxy(),
  })
}

defineProcessDiRegistrar(register)

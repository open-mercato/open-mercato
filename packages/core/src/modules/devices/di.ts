import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { UserDevice } from './data/entities'
import { createDevicesPrivacyHandler } from './lib/privacy'

export function register(container: AppContainer) {
  container.register({
    UserDevice: asValue(UserDevice),
    devicesPrivacyHandler: asScopedService((scope) =>
      createDevicesPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
  })
}

defineProcessDiRegistrar(register)

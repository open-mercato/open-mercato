import { asFunction } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { createModuleConfigService } from './lib/module-config-service'

export function register(container: AppContainer) {
  container.register({
    moduleConfigService: asFunction(({ scope }: { scope: AppContainer }) => createModuleConfigService(scope))
      .inject((scope) => ({ scope }))
      .scoped()
      .proxy(),
  })
}


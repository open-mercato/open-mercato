import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { registerDateLocaleSettingsScopeResolver } from '@open-mercato/shared/lib/date-locale/registry'
import { createModuleConfigService } from './lib/module-config-service'
import { createInstanceConfigInitializer } from './lib/instance-config-initializer'
import { resolveDateLocaleSettingsForScopeWithReporting } from './lib/date-locale-settings'

registerDateLocaleSettingsScopeResolver(resolveDateLocaleSettingsForScopeWithReporting)

export function register(container: AppContainer) {
  container.register({
    moduleConfigService: asScopedService(createModuleConfigService),
    instanceConfigInitializer: asScopedService(createInstanceConfigInitializer),
  })
}

defineProcessDiRegistrar(register)

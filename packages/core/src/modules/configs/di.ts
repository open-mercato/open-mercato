import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import {
  registerDateLocaleSettingsResolver,
  registerDateLocaleSettingsScopeResolver,
} from '@open-mercato/shared/lib/date-locale/registry'
import { createModuleConfigService } from './lib/module-config-service'
import { createInstanceConfigInitializer } from './lib/instance-config-initializer'
import {
  resolveDateLocaleSettingsForScopeWithReporting,
  resolveDateLocaleSettingsFromCookies,
} from './lib/date-locale-settings'

// Registered at module scope, like the translations supported-locales resolver: the root layout
// resolves date/locale settings before any request container exists, so a slot filled inside
// `register()` would be empty on the first render of a fresh process.
registerDateLocaleSettingsResolver(resolveDateLocaleSettingsFromCookies)
registerDateLocaleSettingsScopeResolver(resolveDateLocaleSettingsForScopeWithReporting)

export function register(container: AppContainer) {
  container.register({
    moduleConfigService: asScopedService(createModuleConfigService),
    instanceConfigInitializer: asScopedService(createInstanceConfigInitializer),
  })
}

defineProcessDiRegistrar(register)

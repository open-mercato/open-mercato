import { defineProcessDiRegistrar, registerProcessActivation } from '@open-mercato/shared/lib/di/process-registrar'
import { asValue } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { registerDataSyncAdapter } from '@open-mercato/core/modules/data_sync/lib/adapter-registry'
import { shopifyDataSyncAdapter } from './lib/adapter'
import { ensureFakeShopifyApiInstalled } from './lib/fake-api'
import { shopifyHealthCheck } from './lib/health'

function registerWithActivation(container: AppContainer, activate: (callback: () => void) => void) {
  activate(() => {
    ensureFakeShopifyApiInstalled()
    registerDataSyncAdapter(shopifyDataSyncAdapter)
  })
  container.register({
    shopifyHealthCheck: asValue(shopifyHealthCheck),
  })
}

export function register(container: AppContainer): void {
  registerWithActivation(container, (activate) => activate())
}

defineProcessDiRegistrar((container: AppContainer) => {
  registerWithActivation(container, (activate) => registerProcessActivation(container, activate))
}, { legacy: register })

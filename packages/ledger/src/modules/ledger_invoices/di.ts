import { asValue } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { checkSettingsAccountDeletion } from './lib/moduleConfig'

export function register(container: AppContainer) {
  container.register({ ledgerAccountDeletionGuard: asValue(checkSettingsAccountDeletion) })
}

defineProcessDiRegistrar(register)

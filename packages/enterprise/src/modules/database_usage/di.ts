import { defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'

export function register(_container: AppContainer) {
  // Services registered as database_usage capabilities are wired.
}

defineProcessDiRegistrar(register)

import { defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { asFunction } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { createAnalyticsRegistry } from './services/analyticsRegistry'
import { createDashboardsPrivacyHandler } from './lib/privacy'

export function register(container: AppContainer): void {
  container.register({
    analyticsRegistry: asFunction(() => createAnalyticsRegistry()).scoped(),
    dashboardsPrivacyHandler: asFunction(({ em }: { em: EntityManager }) => createDashboardsPrivacyHandler(em))
      .scoped()
      .proxy(),
  })
}

defineProcessDiRegistrar(register)

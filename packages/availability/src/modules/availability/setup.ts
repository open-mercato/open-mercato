import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { registerAvailabilityReservationSweeperSchedules } from './lib/scheduling'

const logger = createLogger('availability')

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    admin: ['availability.*'],
    employee: ['availability.policies.view'],
  },

  async seedDefaults({ container, tenantId }) {
    try {
      await registerAvailabilityReservationSweeperSchedules(container, { tenantId })
    } catch (error) {
      logger.warn('Failed to register availability reservation sweep schedules', { tenantId, err: error })
      getTelemetryRuntime()?.reportError(error, { module: 'availability', code: 'availability.schedules.register_failed' })
    }
  },
}

export default setup

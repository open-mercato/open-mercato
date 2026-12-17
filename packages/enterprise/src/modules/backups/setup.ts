import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { closeBackupConfigDrivers, resolveBackupConfig } from './lib/config'
import { seedDefaultBackupSchedules } from './lib/scheduleService'

const logger = createLogger('backups').child({ component: 'setup' })

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    superadmin: ['backups.*'],
  },

  async seedDefaults({ container }) {
    let config: Awaited<ReturnType<typeof resolveBackupConfig>> | null = null
    try {
      config = await resolveBackupConfig(process.env, { describeOnly: true })
      await seedDefaultBackupSchedules(container, config)
    } catch (error) {
      logger.warn('Failed to seed default backup schedules', { err: error })
      getTelemetryRuntime()?.reportError(error, { module: 'backups', code: 'backups.seed_schedules_failed' })
    } finally {
      if (config) {
        await closeBackupConfigDrivers(config)
      }
    }
  },
}

export default setup

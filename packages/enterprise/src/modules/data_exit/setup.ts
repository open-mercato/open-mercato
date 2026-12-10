import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { DATA_EXIT_DISPATCH_QUEUE, DATA_EXIT_EXPIRE_QUEUE } from './lib/constants'

const logger = createLogger('data_exit').child({ component: 'setup' })

export const DATA_EXIT_DISPATCH_SCHEDULE_ID = '0d5e7c1a-6a43-5f0e-9f1b-3d2a8c7e1001'
export const DATA_EXIT_EXPIRE_SCHEDULE_ID = '0d5e7c1a-6a43-5f0e-9f1b-3d2a8c7e1002'

type SchedulerServiceLike = {
  register: (registration: {
    id: string
    name: string
    description?: string
    scopeType: 'system'
    scheduleType: 'cron'
    scheduleValue: string
    timezone?: string
    targetType: 'queue'
    targetQueue: string
    sourceType: 'module'
    sourceModule: string
    isEnabled?: boolean
  }) => Promise<void>
}

type ContainerLike = { hasRegistration?: (name: string) => boolean; resolve: (name: string) => unknown }

export function hasDataExitScheduler(container: ContainerLike): boolean {
  return typeof container.hasRegistration === 'function' && container.hasRegistration('schedulerService')
}

export async function registerDataExitSchedules(container: ContainerLike): Promise<boolean> {
  if (!hasDataExitScheduler(container)) return false
  const scheduler = container.resolve('schedulerService') as SchedulerServiceLike
  await scheduler.register({
    id: DATA_EXIT_DISPATCH_SCHEDULE_ID,
    name: 'Data exit — dispatch due runs',
    description: 'Queues scheduled data exits that are due and re-queues runs whose worker was lost.',
    scopeType: 'system',
    scheduleType: 'cron',
    scheduleValue: '*/5 * * * *',
    timezone: 'UTC',
    targetType: 'queue',
    targetQueue: DATA_EXIT_DISPATCH_QUEUE,
    sourceType: 'module',
    sourceModule: 'data_exit',
    isEnabled: true,
  })
  await scheduler.register({
    id: DATA_EXIT_EXPIRE_SCHEDULE_ID,
    name: 'Data exit — expire archives',
    description: 'Deletes data exit archive parts whose retention period ended.',
    scopeType: 'system',
    scheduleType: 'cron',
    scheduleValue: '17 3 * * *',
    timezone: 'UTC',
    targetType: 'queue',
    targetQueue: DATA_EXIT_EXPIRE_QUEUE,
    sourceType: 'module',
    sourceModule: 'data_exit',
    isEnabled: true,
  })
  return true
}

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    superadmin: ['data_exit.*'],
  },

  async seedDefaults({ container }) {
    try {
      await registerDataExitSchedules(container as unknown as ContainerLike)
    } catch (error) {
      logger.warn('Failed to register data exit schedules', { err: error })
      getTelemetryRuntime()?.reportError(error, { module: 'data_exit', code: 'data_exit.schedule_registration_failed' })
    }
  },
}

export default setup

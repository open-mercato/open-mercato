import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  PRIVACY_DISPATCH_QUEUE,
  PRIVACY_DISPATCH_SCHEDULE_ID,
  PRIVACY_RETENTION_QUEUE,
  PRIVACY_RETENTION_SCHEDULE_ID,
} from './lib/constants'
import { registerPrivacyDataRetentionSchedule } from './lib/retentionRunnerService'

const logger = createLogger('privacy').child({ component: 'setup' })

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

export function hasPrivacyScheduler(container: ContainerLike): boolean {
  return typeof container.hasRegistration === 'function' && container.hasRegistration('schedulerService')
}

export async function registerPrivacySchedules(container: ContainerLike): Promise<boolean> {
  if (!hasPrivacyScheduler(container)) return false
  const scheduler = container.resolve('schedulerService') as SchedulerServiceLike
  await scheduler.register({
    id: PRIVACY_DISPATCH_SCHEDULE_ID,
    name: 'Privacy requests — recover interrupted Data Exit dispatches',
    description: 'Reclaims and reconciles confirmed privacy request actions whose Data Exit handoff was interrupted.',
    scopeType: 'system',
    scheduleType: 'cron',
    scheduleValue: '*/5 * * * *',
    timezone: 'UTC',
    targetType: 'queue',
    targetQueue: PRIVACY_DISPATCH_QUEUE,
    sourceType: 'module',
    sourceModule: 'privacy',
    isEnabled: true,
  })
  await scheduler.register({
    id: PRIVACY_RETENTION_SCHEDULE_ID,
    name: 'Privacy requests — daily evidence and retention sweep',
    description: 'Scrubs expired intake source IP evidence, unused review tokens, and expired closed-case subject links.',
    scopeType: 'system',
    scheduleType: 'cron',
    scheduleValue: '23 3 * * *',
    timezone: 'UTC',
    targetType: 'queue',
    targetQueue: PRIVACY_RETENTION_QUEUE,
    sourceType: 'module',
    sourceModule: 'privacy',
    isEnabled: true,
  })
  await registerPrivacyDataRetentionSchedule(container)
  return true
}

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    superadmin: ['privacy.*'],
  },
  defaultCustomerRoleFeatures: {
    portal_admin: ['portal.privacy_requests.submit'],
    buyer: ['portal.privacy_requests.submit'],
    viewer: ['portal.privacy_requests.submit'],
  },

  async seedDefaults({ container }) {
    try {
      await registerPrivacySchedules(container as unknown as ContainerLike)
    } catch (error) {
      logger.warn('Failed to register privacy schedules', { err: error })
      getTelemetryRuntime()?.reportError(error, { module: 'privacy', code: 'privacy.schedule_registration_failed' })
    }
  },
}

export default setup

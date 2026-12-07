import { randomUUID } from 'node:crypto'
import { validateCron, validateCronExpression, type ScheduleRegistration } from '@open-mercato/scheduler'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { BackupScheduleItemInput, BackupSchedulePreset } from '../data/validators'
import type { ResolvedBackupConfig } from './config'
import { BACKUPS_RETENTION_QUEUE, BACKUPS_RUN_QUEUE } from './runService'

export const BACKUPS_DEFAULT_SCHEDULE_ID = 'b5e7c100-9333-4a10-8b20-106720000001'
export const BACKUPS_RETENTION_SCHEDULE_ID = 'b5e7c100-9333-4a10-8b20-106720000002'

const MIN_INTERVAL_MS = 60 * 60 * 1000

export interface ScheduledJobLike {
  id: string
  name?: string
  scheduleType: string
  scheduleValue: string
  timezone?: string | null
  targetType: string
  targetQueue?: string | null
  targetPayload?: Record<string, unknown> | null
  isEnabled: boolean
  nextRunAt?: Date | string | null
  sourceModule?: string | null
  deletedAt?: Date | null
}

export interface SchedulerServiceLike {
  register(registration: ScheduleRegistration): Promise<void>
  unregister(scheduleId: string): Promise<void>
  findByModule(moduleId: string, limit?: number): Promise<ScheduledJobLike[]>
  exists(scheduleId: string): Promise<boolean>
}

export interface BackupScheduleDto {
  id: string
  enabled: boolean
  preset: BackupSchedulePreset
  cron: string
  timezone: 'UTC'
  verifyAfter: boolean
  nextRunAt: string | null
}

export type BackupCronValidationResult =
  | { ok: true; nextRunAt: Date }
  | { ok: false; code: 'invalid_cron' | 'cron_interval_too_short'; error: string }

export function validateBackupCron(
  cron: string,
  timezone: string = 'UTC',
  currentDate?: Date,
): BackupCronValidationResult {
  const trimmed = cron.trim()
  if (!validateCron(trimmed)) {
    return {
      ok: false,
      code: 'invalid_cron',
      error: 'Cron expression must be a valid 5-field standard cron schedule.',
    }
  }

  const parsed = validateCronExpression(trimmed, {
    count: 6,
    timezone,
    currentDate: currentDate ?? new Date(),
  })
  if (!parsed.ok || !parsed.nextRuns || parsed.nextRuns.length === 0) {
    return {
      ok: false,
      code: 'invalid_cron',
      error: parsed.error ?? 'Invalid cron expression.',
    }
  }

  for (let i = 1; i < parsed.nextRuns.length; i++) {
    const deltaMs = parsed.nextRuns[i].getTime() - parsed.nextRuns[i - 1].getTime()
    if (deltaMs < MIN_INTERVAL_MS) {
      return {
        ok: false,
        code: 'cron_interval_too_short',
        error: 'Scheduled backups must run at least 1 hour apart.',
      }
    }
  }

  return { ok: true, nextRunAt: parsed.nextRuns[0] }
}

export function inferBackupPreset(cron: string): BackupSchedulePreset {
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) return 'custom'
  const [minute, hour, dom, month, dow] = parts
  if (!/^\d{1,2}$/.test(minute)) return 'custom'
  if (dom === '*' && month === '*' && dow === '*') {
    if (/^\d{1,2}$/.test(hour)) return 'daily'
    if (/^\d{1,2},\d{1,2}$/.test(hour) || /^\*\/12$/.test(hour) || /^\d{1,2}\/12$/.test(hour)) {
      return 'twice_daily'
    }
  }
  if (/^\d{1,2}$/.test(hour) && dom === '*' && month === '*' && /^[0-7]$/.test(dow)) {
    return 'weekly'
  }
  return 'custom'
}

export function resolveSchedulerService(container: AppContainer): SchedulerServiceLike | null {
  if (typeof container.hasRegistration === 'function' && !container.hasRegistration('schedulerService')) {
    return null
  }
  return tryResolve<SchedulerServiceLike>(container, 'schedulerService') ?? null
}

function toScheduleDto(job: ScheduledJobLike): BackupScheduleDto {
  const payload = (job.targetPayload ?? {}) as Record<string, unknown>
  const presetRaw = payload.preset
  const preset: BackupSchedulePreset =
    presetRaw === 'daily' || presetRaw === 'twice_daily' || presetRaw === 'weekly' || presetRaw === 'custom'
      ? presetRaw
      : inferBackupPreset(job.scheduleValue)
  const verifyAfter = payload.verifyAfter === true

  let nextRunAt: string | null = null
  if (job.isEnabled) {
    if (job.nextRunAt instanceof Date) {
      nextRunAt = job.nextRunAt.toISOString()
    } else if (typeof job.nextRunAt === 'string' && job.nextRunAt.length > 0) {
      nextRunAt = job.nextRunAt
    } else {
      const validated = validateBackupCron(job.scheduleValue, 'UTC')
      if (validated.ok) nextRunAt = validated.nextRunAt.toISOString()
    }
  }

  return {
    id: job.id,
    enabled: Boolean(job.isEnabled),
    preset,
    cron: job.scheduleValue,
    timezone: 'UTC',
    verifyAfter,
    nextRunAt,
  }
}

export async function listBackupSchedules(
  container: AppContainer,
  config: ResolvedBackupConfig,
): Promise<{ schedulerAvailable: boolean; schedules: BackupScheduleDto[] }> {
  const scheduler = resolveSchedulerService(container)
  if (!scheduler) {
    return { schedulerAvailable: false, schedules: [] }
  }

  const jobs = await scheduler.findByModule('backups', 100)
  const backupJobs = jobs.filter(
    (job) => !job.deletedAt && job.targetQueue === BACKUPS_RUN_QUEUE && job.id !== BACKUPS_RETENTION_SCHEDULE_ID,
  )

  if (backupJobs.length === 0) {
    return {
      schedulerAvailable: true,
      schedules: [
        {
          id: BACKUPS_DEFAULT_SCHEDULE_ID,
          enabled: false,
          preset: inferBackupPreset(config.defaultCron),
          cron: config.defaultCron,
          timezone: 'UTC',
          verifyAfter: false,
          nextRunAt: null,
        },
      ],
    }
  }

  return {
    schedulerAvailable: true,
    schedules: backupJobs.map(toScheduleDto),
  }
}

export async function saveBackupSchedules(
  container: AppContainer,
  inputs: BackupScheduleItemInput[],
  config: ResolvedBackupConfig,
): Promise<
  | { ok: true; schedules: BackupScheduleDto[] }
  | { ok: false; status: number; code: string; error: string; missing?: string[] }
> {
  const scheduler = resolveSchedulerService(container)
  if (!scheduler) {
    return {
      ok: false,
      status: 503,
      code: 'scheduler_unavailable',
      error: 'The scheduler module is not available.',
    }
  }

  for (const item of inputs) {
    if (item.enabled && !config.configured) {
      return {
        ok: false,
        status: 412,
        code: 'backup_not_configured',
        error: 'Configure backup recipients and target before enabling scheduled backups.',
        missing: config.missing,
      }
    }
    const validation = validateBackupCron(item.cron, item.timezone ?? 'UTC')
    if (!validation.ok) {
      return {
        ok: false,
        status: 400,
        code: validation.code,
        error: validation.error,
      }
    }
  }

  const existingJobs = await scheduler.findByModule('backups', 100)
  const existingBackupIds = new Set(
    existingJobs
      .filter((job) => !job.deletedAt && job.targetQueue === BACKUPS_RUN_QUEUE && job.id !== BACKUPS_RETENTION_SCHEDULE_ID)
      .map((job) => job.id),
  )

  const keptIds = new Set<string>()
  const resolvedItems: Array<{ id: string; item: BackupScheduleItemInput; index: number }> = []
  for (let i = 0; i < inputs.length; i++) {
    const item = inputs[i]
    const id = item.id ?? (i === 0 ? BACKUPS_DEFAULT_SCHEDULE_ID : randomUUID())
    if (id === BACKUPS_RETENTION_SCHEDULE_ID) {
      return {
        ok: false,
        status: 400,
        code: 'validation_failed',
        error: 'Reserved retention schedule ID cannot be overwritten.',
      }
    }
    if (keptIds.has(id)) {
      return {
        ok: false,
        status: 400,
        code: 'duplicate_schedule_id',
        error: 'Duplicate schedule identifier in request.',
      }
    }
    if (item.id && !existingBackupIds.has(item.id)) {
      const canClaimDefault =
        item.id === BACKUPS_DEFAULT_SCHEDULE_ID && !(await scheduler.exists(item.id))
      if (!canClaimDefault) {
        return {
          ok: false,
          status: 400,
          code: 'invalid_schedule_id',
          error: 'Schedule identifier does not belong to the backups module.',
        }
      }
    }
    keptIds.add(id)
    resolvedItems.push({ id, item, index: i })
  }

  for (const { id, item, index: i } of resolvedItems) {
    await scheduler.register({
      id,
      name: i === 0 ? 'Instance database backup' : `Instance database backup #${i + 1}`,
      description: 'Scheduled whole-database encrypted backup via the Enterprise backups engine.',
      scopeType: 'system',
      scheduleType: 'cron',
      scheduleValue: item.cron.trim(),
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: BACKUPS_RUN_QUEUE,
      targetPayload: {
        trigger: 'schedule',
        scheduleId: id,
        preset: item.preset,
        verifyAfter: Boolean(item.verifyAfter),
      },
      sourceType: 'module',
      sourceModule: 'backups',
      isEnabled: item.enabled,
    })
  }

  for (const oldId of existingBackupIds) {
    if (!keptIds.has(oldId)) {
      await scheduler.unregister(oldId)
    }
  }

  const updated = await listBackupSchedules(container, config)
  return { ok: true, schedules: updated.schedules }
}

export async function seedDefaultBackupSchedules(
  container: AppContainer,
  config: ResolvedBackupConfig,
): Promise<{ seededDefault: boolean; seededRetention: boolean }> {
  const scheduler = resolveSchedulerService(container)
  if (!scheduler) {
    return { seededDefault: false, seededRetention: false }
  }

  let seededDefault = false
  let seededRetention = false

  const hasDefault = await scheduler.exists(BACKUPS_DEFAULT_SCHEDULE_ID)
  if (!hasDefault) {
    const cronValidation = validateBackupCron(config.defaultCron, 'UTC')
    const cron = cronValidation.ok ? config.defaultCron : '0 2 * * *'
    await scheduler.register({
      id: BACKUPS_DEFAULT_SCHEDULE_ID,
      name: 'Instance database backup',
      description: 'Default scheduled whole-database encrypted backup (disabled until recipients and target are configured).',
      scopeType: 'system',
      scheduleType: 'cron',
      scheduleValue: cron,
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: BACKUPS_RUN_QUEUE,
      targetPayload: {
        trigger: 'schedule',
        scheduleId: BACKUPS_DEFAULT_SCHEDULE_ID,
        preset: inferBackupPreset(cron),
        verifyAfter: false,
      },
      sourceType: 'module',
      sourceModule: 'backups',
      isEnabled: config.configured,
    })
    seededDefault = true
  }

  const hasRetention = await scheduler.exists(BACKUPS_RETENTION_SCHEDULE_ID)
  if (!hasRetention) {
    await scheduler.register({
      id: BACKUPS_RETENTION_SCHEDULE_ID,
      name: 'Instance backup retention sweep',
      description: 'Daily cleanup of encrypted backup archives past OM_BACKUP_RETENTION_DAYS (never deletes newest completed backup).',
      scopeType: 'system',
      scheduleType: 'cron',
      scheduleValue: '0 4 * * *',
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: BACKUPS_RETENTION_QUEUE,
      targetPayload: {
        trigger: 'schedule',
      },
      sourceType: 'module',
      sourceModule: 'backups',
      isEnabled: true,
    })
    seededRetention = true
  }

  return { seededDefault, seededRetention }
}

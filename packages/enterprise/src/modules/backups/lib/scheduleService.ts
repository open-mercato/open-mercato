import { randomUUID } from 'node:crypto'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { ScheduledJob, validateCron, validateCronExpression, type SchedulerService } from '@open-mercato/scheduler'
import { buildOptimisticLockConflictBody } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isResourceLockEnabled, parseOptimisticLockEnv } from '@open-mercato/shared/lib/crud/optimistic-lock'
import {
  OPTIMISTIC_LOCK_ENV_VAR,
  OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
  type OptimisticLockConflictBody,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import {
  BACKUPS_SCHEDULE_RESOURCE_KIND,
  MAX_BACKUP_SCHEDULES,
  type BackupPutSchedulesInput,
  type BackupScheduleItemInput,
  type BackupSchedulePreset,
} from '../data/validators'
import { DEFAULT_BACKUP_DESTINATION_ID, type ResolvedBackupConfig } from './config'
import { BACKUPS_RETENTION_QUEUE, BACKUPS_RUN_QUEUE } from './runService'
import { findDestinationById, getEffectiveDestinations } from './storageTarget'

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
  updatedAt?: Date | string
  sourceModule?: string | null
  sourceType?: 'user' | 'module'
  scopeType?: 'system' | 'organization' | 'tenant'
  tenantId?: string | null
  organizationId?: string | null
  deletedAt?: Date | null
}

export interface SchedulerServiceLike {
  register: SchedulerService['register']
  findByModule(moduleId: string, limit?: number): Promise<ScheduledJobLike[]>
  exists(scheduleId: string): Promise<boolean>
}

export interface BackupScheduleDto {
  id: string
  destinationId: string
  destinationLabel: string | null
  destinationProviderId: string | null
  destinationConfigured: boolean
  destinationMissing: boolean
  label: string | null
  enabled: boolean
  preset: BackupSchedulePreset
  cron: string
  timezone: 'UTC'
  verifyAfter: boolean
  nextRunAt: string | null
  updatedAt: string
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

function isBackupRunScheduleJob(job: ScheduledJobLike): boolean {
  return (
    !job.deletedAt &&
    job.sourceType === 'module' &&
    job.scopeType === 'system' &&
    !job.tenantId &&
    !job.organizationId &&
    job.targetType === 'queue' &&
    job.targetQueue === BACKUPS_RUN_QUEUE &&
    job.id !== BACKUPS_RETENTION_SCHEDULE_ID
  )
}

export interface RawEnabledScheduleBinding {
  id: string
  explicitDestinationId: string | null
  enabled: boolean
}

/**
 * Reads persisted backup schedule bindings directly from schedulerService before config resolution,
 * allowing status endpoints to preserve monitored schedule intent even if config resolution fails
 * or a destination was removed from OM_BACKUP_DESTINATIONS.
 */
export async function readBackupScheduleBindings(
  container: AppContainer,
): Promise<{ schedulerAvailable: boolean; bindings: RawEnabledScheduleBinding[] }> {
  const scheduler = resolveSchedulerService(container)
  if (!scheduler) {
    return { schedulerAvailable: false, bindings: [] }
  }
  const jobs = await scheduler.findByModule('backups', 100)
  const backupJobs = jobs.filter(isBackupRunScheduleJob)
  const bindings: RawEnabledScheduleBinding[] = backupJobs.map((job) => {
    const payload = (job.targetPayload ?? {}) as Record<string, unknown>
    const rawDestId = typeof payload.destinationId === 'string' && payload.destinationId.trim().length > 0
      ? payload.destinationId.trim()
      : null
    return {
      id: job.id,
      explicitDestinationId: rawDestId,
      enabled: Boolean(job.isEnabled),
    }
  })
  return { schedulerAvailable: true, bindings }
}

function resolveDefaultDestinationId(config: ResolvedBackupConfig): string {
  return config.defaultDestinationId ?? getEffectiveDestinations(config)[0]?.id ?? DEFAULT_BACKUP_DESTINATION_ID
}

function toScheduleDto(job: ScheduledJobLike, config: ResolvedBackupConfig): BackupScheduleDto {
  const payload = (job.targetPayload ?? {}) as Record<string, unknown>
  const presetRaw = payload.preset
  const preset: BackupSchedulePreset =
    presetRaw === 'daily' || presetRaw === 'twice_daily' || presetRaw === 'weekly' || presetRaw === 'custom'
      ? presetRaw
      : inferBackupPreset(job.scheduleValue)
  const verifyAfter = payload.verifyAfter === true
  const rawDestId = typeof payload.destinationId === 'string' && payload.destinationId.trim().length > 0
    ? payload.destinationId.trim()
    : null
  const destinationId = rawDestId ?? resolveDefaultDestinationId(config)
  const matchedDest = findDestinationById(config, destinationId)
  const label = typeof payload.label === 'string' && payload.label.trim().length > 0
    ? payload.label.trim()
    : null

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
    destinationId,
    destinationLabel: matchedDest?.label ?? null,
    destinationProviderId: matchedDest?.providerId ?? null,
    destinationConfigured: Boolean(matchedDest && matchedDest.configured && config.configured),
    destinationMissing: matchedDest === null,
    label,
    enabled: Boolean(job.isEnabled),
    preset,
    cron: job.scheduleValue,
    timezone: 'UTC',
    verifyAfter,
    nextRunAt,
    updatedAt: normalizeScheduleVersion(job.updatedAt),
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
  const backupJobs = jobs.filter(isBackupRunScheduleJob)

  if (backupJobs.length === 0) {
    if (config.multiDestination) {
      return { schedulerAvailable: true, schedules: [] }
    }
    const defaultDestId = resolveDefaultDestinationId(config)
    const defaultDest = findDestinationById(config, defaultDestId)
    return {
      schedulerAvailable: true,
      schedules: [
        {
          id: BACKUPS_DEFAULT_SCHEDULE_ID,
          destinationId: defaultDestId,
          destinationLabel: defaultDest?.label ?? null,
          destinationProviderId: defaultDest?.providerId ?? null,
          destinationConfigured: Boolean(defaultDest && defaultDest.configured && config.configured),
          destinationMissing: defaultDest === null,
          label: null,
          enabled: false,
          preset: inferBackupPreset(config.defaultCron),
          cron: config.defaultCron,
          timezone: 'UTC',
          verifyAfter: false,
          nextRunAt: null,
          updatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
        },
      ],
    }
  }

  return {
    schedulerAvailable: true,
    schedules: backupJobs.map((job) => toScheduleDto(job, config)),
  }
}

function normalizeScheduleVersion(value?: Date | string): string {
  return value ? new Date(value).toISOString() : OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION
}

function compareScheduleVersions(
  current: Map<string, ScheduledJob>,
  expectedVersions: BackupPutSchedulesInput['expectedVersions'],
): OptimisticLockConflictBody | null {
  if (
    !expectedVersions ||
    !isResourceLockEnabled(
      parseOptimisticLockEnv(process.env[OPTIMISTIC_LOCK_ENV_VAR]),
      BACKUPS_SCHEDULE_RESOURCE_KIND,
    )
  ) return null

  const expected = new Map(expectedVersions.map(({ id, updatedAt }) => [id, normalizeScheduleVersion(updatedAt)]))
  for (const id of new Set([...current.keys(), ...expected.keys()])) {
    const currentVersion = normalizeScheduleVersion(current.get(id)?.updatedAt)
    const expectedVersion = expected.get(id) ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION
    if (currentVersion !== expectedVersion) {
      return buildOptimisticLockConflictBody(currentVersion, expectedVersion)
    }
  }
  return null
}

type SaveBackupSchedulesResult =
  | { ok: true; schedules: BackupScheduleDto[] }
  | { ok: false; status: number; code: string; error: string; missing?: string[]; conflict?: OptimisticLockConflictBody }

export async function saveBackupSchedules(
  container: AppContainer,
  inputs: BackupScheduleItemInput[],
  config: ResolvedBackupConfig,
  expectedVersions?: BackupPutSchedulesInput['expectedVersions'],
): Promise<SaveBackupSchedulesResult> {
  const scheduler = resolveSchedulerService(container)
  if (!scheduler) {
    return {
      ok: false,
      status: 503,
      code: 'scheduler_unavailable',
      error: 'The scheduler module is not available.',
    }
  }

  if (inputs.length > MAX_BACKUP_SCHEDULES) {
    return {
      ok: false,
      status: 400,
      code: 'validation_failed',
      error: `At most ${MAX_BACKUP_SCHEDULES} backup schedules are supported.`,
    }
  }

  const defaultDestinationId = resolveDefaultDestinationId(config)

  for (const item of inputs) {
    const targetDestId = item.destinationId?.trim() || defaultDestinationId
    const matchedDest = findDestinationById(config, targetDestId)
    if (item.enabled) {
      if (!matchedDest) {
        return {
          ok: false,
          status: 400,
          code: 'unknown_destination',
          error: `Backup destination "${targetDestId}" is not declared in the environment.`,
        }
      }
      if (!config.configured || !matchedDest.configured) {
        const missing = Array.from(new Set([...(config.missing ?? []), ...(matchedDest.missing ?? [])]))
        return {
          ok: false,
          status: 412,
          code: 'backup_not_configured',
          error: 'Configure backup recipients and target before enabling scheduled backups.',
          missing,
        }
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

  const em = container.resolve<EntityManager>('em')
  const afterCommitCallbacks: Array<() => Promise<void>> = []
  const result = await em.fork().transactional<SaveBackupSchedulesResult>(async (tx) => {
    await tx.execute('select pg_advisory_xact_lock(hashtext(?))', ['backups:schedules'])
    const existingJobs = await findWithDecryption(tx, ScheduledJob, {
      sourceModule: 'backups',
      sourceType: 'module',
      scopeType: 'system',
      tenantId: null,
      organizationId: null,
      deletedAt: null,
      targetType: 'queue',
      targetQueue: BACKUPS_RUN_QUEUE,
      id: { $ne: BACKUPS_RETENTION_SCHEDULE_ID },
    }, { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'asc' } })
    const existingById = new Map(existingJobs.map((job) => [job.id, job]))
    const conflict = compareScheduleVersions(existingById, expectedVersions)
    if (conflict) return { ok: false, status: 409, ...conflict, conflict }

    const candidateNewIds = Array.from(
      new Set(
        inputs
          .map((item, i) => {
            if (item.id) return !existingById.has(item.id) ? item.id : null
            const isLegacyFirst =
              !config.multiDestination &&
              i === 0 &&
              existingJobs.length === 0 &&
              inputs.length === 1 &&
              !existingById.has(BACKUPS_DEFAULT_SCHEDULE_ID)
            return isLegacyFirst ? BACKUPS_DEFAULT_SCHEDULE_ID : null
          })
          .filter((value): value is string => value !== null),
      ),
    )
    const occupiedNewIds = new Set<string>()
    let softDeletedDefaultJob: ScheduledJob | null = null
    if (candidateNewIds.length > 0) {
      const occupied = await findWithDecryption(tx, ScheduledJob, { id: { $in: candidateNewIds } })
      for (const row of occupied) {
        const isOwnedSoftDeletedDefault =
          row.id === BACKUPS_DEFAULT_SCHEDULE_ID &&
          row.deletedAt != null &&
          row.sourceModule === 'backups' &&
          row.sourceType === 'module' &&
          row.scopeType === 'system' &&
          !row.tenantId &&
          !row.organizationId &&
          row.targetType === 'queue' &&
          row.targetQueue === BACKUPS_RUN_QUEUE
        if (isOwnedSoftDeletedDefault) {
          softDeletedDefaultJob = row
        } else {
          occupiedNewIds.add(row.id)
        }
      }
    }

    const keptIds = new Set<string>()
    const resolvedItems: Array<{ id: string; item: BackupScheduleItemInput; destinationId: string; label: string | null; index: number }> = []
    for (let i = 0; i < inputs.length; i++) {
      const item = inputs[i]
      const targetDestId = item.destinationId?.trim() || defaultDestinationId
      const matchedDest = findDestinationById(config, targetDestId)
      const isLegacyFirstSave =
        !config.multiDestination &&
        !item.id &&
        i === 0 &&
        existingJobs.length === 0 &&
        inputs.length === 1 &&
        !existingById.has(BACKUPS_DEFAULT_SCHEDULE_ID) &&
        !occupiedNewIds.has(BACKUPS_DEFAULT_SCHEDULE_ID)
      const id = item.id ?? (isLegacyFirstSave ? BACKUPS_DEFAULT_SCHEDULE_ID : randomUUID())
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
      if (!existingById.has(id)) {
        const idOccupied = occupiedNewIds.has(id)
        if (idOccupied || (item.id && id !== BACKUPS_DEFAULT_SCHEDULE_ID)) {
          return {
            ok: false,
            status: 400,
            code: 'invalid_schedule_id',
            error: 'Schedule identifier does not belong to the backups module.',
          }
        }
        // Only existing orphaned schedules may reference an unknown destination (while disabled)
        if (!matchedDest) {
          return {
            ok: false,
            status: 400,
            code: 'unknown_destination',
            error: `Backup destination "${targetDestId}" is not declared in the environment.`,
          }
        }
      } else if (!matchedDest) {
        // Existing schedule: allow keeping its own orphaned destinationId while disabled, reject changing to a different unknown ID
        const prevPayload = (existingById.get(id)?.targetPayload ?? {}) as Record<string, unknown>
        const prevDestId = typeof prevPayload.destinationId === 'string' ? prevPayload.destinationId : defaultDestinationId
        if (prevDestId !== targetDestId) {
          return {
            ok: false,
            status: 400,
            code: 'unknown_destination',
            error: `Backup destination "${targetDestId}" is not declared in the environment.`,
          }
        }
      }
      const normalizedLabel =
        typeof item.label === 'string' && item.label.trim().length > 0 ? item.label.trim() : null
      keptIds.add(id)
      resolvedItems.push({ id, item, destinationId: targetDestId, label: normalizedLabel, index: i })
    }

    for (const { id, item, destinationId, label, index: i } of resolvedItems) {
      const destLabel = findDestinationById(config, destinationId)?.label ?? destinationId
      const jobName = label
        ? `Instance database backup (${label})`
        : config.multiDestination
          ? `Instance database backup (${destLabel})`
          : i === 0
            ? 'Instance database backup'
            : `Instance database backup #${i + 1}`
      if (id === BACKUPS_DEFAULT_SCHEDULE_ID && softDeletedDefaultJob) {
        softDeletedDefaultJob.deletedAt = null
      }
      await scheduler.register({
        id,
        name: jobName,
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
          destinationId,
          ...(label ? { label } : {}),
          preset: item.preset,
          verifyAfter: Boolean(item.verifyAfter),
        },
        sourceType: 'module',
        sourceModule: 'backups',
        isEnabled: item.enabled,
      }, {
        em: tx,
        afterCommit: (callback) => afterCommitCallbacks.push(callback),
      })
    }

    for (const existingJob of existingJobs) {
      if (!keptIds.has(existingJob.id)) {
        if (existingJob.id === BACKUPS_DEFAULT_SCHEDULE_ID) {
          // Soft-delete the seeded default schedule so scheduler.exists() honors operator deletion on future startups.
          existingJob.deletedAt = new Date()
          existingJob.isEnabled = false
        } else {
          tx.remove(existingJob)
        }
      }
    }
    await tx.flush()
    const schedules = keptIds.size > 0
      ? await findWithDecryption(tx, ScheduledJob, {
          sourceModule: 'backups',
          scopeType: 'system',
          tenantId: null,
          organizationId: null,
          id: { $in: [...keptIds] },
        })
      : []
    const updatedById = new Map(schedules.map((job) => [job.id, toScheduleDto(job, config)]))
    const ordered = resolvedItems.flatMap(({ id }) => updatedById.get(id) ?? [])
    return { ok: true, schedules: ordered }
  })
  for (const callback of afterCommitCallbacks) {
    await callback().catch((error: unknown) => {
      reportTelemetryError(error, { module: 'backups', code: 'backups.schedule_sync_failed' })
    })
  }
  return result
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
  let hasAnyRunSchedule = hasDefault
  if (!hasAnyRunSchedule && typeof scheduler.findByModule === 'function') {
    const existingModuleJobs = await scheduler.findByModule('backups', 100)
    hasAnyRunSchedule = existingModuleJobs.some(isBackupRunScheduleJob)
  }
  if (!hasAnyRunSchedule) {
    const cronValidation = validateBackupCron(config.defaultCron, 'UTC')
    const cron = cronValidation.ok ? config.defaultCron : '0 2 * * *'
    const defaultDestinationId = resolveDefaultDestinationId(config)
    const defaultDest = findDestinationById(config, defaultDestinationId)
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
        destinationId: defaultDestinationId,
        preset: inferBackupPreset(cron),
        verifyAfter: false,
      },
      sourceType: 'module',
      sourceModule: 'backups',
      isEnabled: Boolean(config.configured && defaultDest?.configured),
    })
    seededDefault = true
  }

  const hasRetention = await scheduler.exists(BACKUPS_RETENTION_SCHEDULE_ID)
  if (!hasRetention) {
    await scheduler.register({
      id: BACKUPS_RETENTION_SCHEDULE_ID,
      name: 'Instance backup retention sweep',
      description: 'Daily cleanup of encrypted backup archives past OM_BACKUP_RETENTION_DAYS (never deletes newest completed backup per destination).',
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

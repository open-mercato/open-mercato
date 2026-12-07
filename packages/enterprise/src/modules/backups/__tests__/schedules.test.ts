import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { ResolvedBackupConfig } from '../lib/config'
import {
  BACKUPS_DEFAULT_SCHEDULE_ID,
  BACKUPS_RETENTION_SCHEDULE_ID,
  inferBackupPreset,
  listBackupSchedules,
  saveBackupSchedules,
  seedDefaultBackupSchedules,
  validateBackupCron,
  type ScheduledJobLike,
  type SchedulerServiceLike,
} from '../lib/scheduleService'

function buildMockScheduler(): { scheduler: SchedulerServiceLike; jobs: Map<string, ScheduledJobLike> } {
  const jobs = new Map<string, ScheduledJobLike>()
  const scheduler: SchedulerServiceLike = {
    async register(reg) {
      jobs.set(reg.id, {
        id: reg.id,
        name: reg.name,
        scheduleType: reg.scheduleType,
        scheduleValue: reg.scheduleValue,
        timezone: reg.timezone ?? 'UTC',
        targetType: reg.targetType,
        targetQueue: reg.targetQueue ?? null,
        targetPayload: (reg.targetPayload as Record<string, unknown>) ?? null,
        isEnabled: reg.isEnabled ?? true,
        sourceModule: reg.sourceModule ?? 'backups',
        nextRunAt: new Date('2026-12-08T02:00:00.000Z'),
      })
    },
    async unregister(id) {
      jobs.delete(id)
    },
    async findByModule(moduleId) {
      return Array.from(jobs.values()).filter((j) => j.sourceModule === moduleId)
    },
    async exists(id) {
      return jobs.has(id)
    },
  }
  return { scheduler, jobs }
}

function makeConfig(configured: boolean): ResolvedBackupConfig {
  return {
    configured,
    missing: configured ? [] : ['OM_BACKUP_RECIPIENTS_FILE', 'OM_BACKUP_TARGET'],
    recipientsFile: configured ? '/tmp/r.txt' : null,
    recipients: configured ? ['age1test'] : [],
    recipientCount: configured ? 1 : 0,
    recipientSetFingerprint: configured ? 'a'.repeat(64) : null,
    identityFile: null,
    target: configured ? { kind: 'directory', outputDir: '/tmp/out', label: 'Directory · out' } : null,
    targetSummary: configured ? { kind: 'directory', label: 'Directory · out' } : null,
    workspaceDir: configured ? '/tmp/ws' : null,
    sourceService: null,
    serviceFile: null,
    passwordFile: null,
    binariesDir: '',
    freshnessHours: 26,
    retentionDays: 35,
    requireVerifiedForFreshness: false,
    defaultCron: '0 2 * * *',
    heartbeatStaleMs: 600_000,
    heartbeatIntervalMs: 5_000,
    progressThrottleMs: 2_000,
    jobs: 2,
  }
}

describe('backups schedule service and cron validation', () => {
  it('validates 5-field cron expressions and enforces minimum 1-hour interval', () => {
    expect(validateBackupCron('0 2 * * *').ok).toBe(true)
    expect(validateBackupCron('0 */2 * * *').ok).toBe(true)
    expect(validateBackupCron('15 * * * *').ok).toBe(true)
    expect(validateBackupCron('0 3 * * 0').ok).toBe(true)

    const tooFrequent = validateBackupCron('*/30 * * * *')
    expect(tooFrequent.ok).toBe(false)
    if (!tooFrequent.ok) expect(tooFrequent.code).toBe('cron_interval_too_short')

    const everyMinute = validateBackupCron('* * * * *')
    expect(everyMinute.ok).toBe(false)
    if (!everyMinute.ok) expect(everyMinute.code).toBe('cron_interval_too_short')

    const invalid = validateBackupCron('not a cron')
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) expect(invalid.code).toBe('invalid_cron')

    const sixFields = validateBackupCron('0 0 2 * * *')
    expect(sixFields.ok).toBe(false)
    if (!sixFields.ok) expect(sixFields.code).toBe('invalid_cron')
  })

  it('infers frequency presets from cron expressions', () => {
    expect(inferBackupPreset('0 2 * * *')).toBe('daily')
    expect(inferBackupPreset('0 2,14 * * *')).toBe('twice_daily')
    expect(inferBackupPreset('0 3 * * 0')).toBe('weekly')
    expect(inferBackupPreset('0 */4 * * *')).toBe('custom')
  })

  it('handles absent schedulerService gracefully', async () => {
    const container = {
      hasRegistration: () => false,
      resolve: () => undefined,
    } as unknown as AppContainer

    const listed = await listBackupSchedules(container, makeConfig(true))
    expect(listed).toEqual({ schedulerAvailable: false, schedules: [] })

    const saved = await saveBackupSchedules(
      container,
      [{ enabled: true, preset: 'daily', cron: '0 2 * * *', timezone: 'UTC', verifyAfter: false }],
      makeConfig(true),
    )
    expect(saved.ok).toBe(false)
    if (!saved.ok) {
      expect(saved.status).toBe(503)
      expect(saved.code).toBe('scheduler_unavailable')
    }
  })

  it('seeds default disabled-until-configured schedule and retention schedule without overwriting existing', async () => {
    const { scheduler, jobs } = buildMockScheduler()
    const container = {
      hasRegistration: (key: string) => key === 'schedulerService',
      resolve: (key: string) => (key === 'schedulerService' ? scheduler : undefined),
    } as unknown as AppContainer

    const first = await seedDefaultBackupSchedules(container, makeConfig(false))
    expect(first).toEqual({ seededDefault: true, seededRetention: true })
    expect(jobs.get(BACKUPS_DEFAULT_SCHEDULE_ID)?.isEnabled).toBe(false)
    expect(jobs.get(BACKUPS_RETENTION_SCHEDULE_ID)?.isEnabled).toBe(true)

    // Re-running does not overwrite
    const second = await seedDefaultBackupSchedules(container, makeConfig(true))
    expect(second).toEqual({ seededDefault: false, seededRetention: false })
  })

  it('refuses enabling schedules when unconfigured and saves valid schedules when configured', async () => {
    const { scheduler, jobs } = buildMockScheduler()
    const container = {
      hasRegistration: (key: string) => key === 'schedulerService',
      resolve: (key: string) => (key === 'schedulerService' ? scheduler : undefined),
    } as unknown as AppContainer

    await seedDefaultBackupSchedules(container, makeConfig(false))

    const refused = await saveBackupSchedules(
      container,
      [{ id: BACKUPS_DEFAULT_SCHEDULE_ID, enabled: true, preset: 'daily', cron: '0 3 * * *', timezone: 'UTC', verifyAfter: true }],
      makeConfig(false),
    )
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.status).toBe(412)

    const saved = await saveBackupSchedules(
      container,
      [{ id: BACKUPS_DEFAULT_SCHEDULE_ID, enabled: true, preset: 'daily', cron: '0 3 * * *', timezone: 'UTC', verifyAfter: true }],
      makeConfig(true),
    )
    expect(saved.ok).toBe(true)
    if (saved.ok) {
      expect(saved.schedules).toHaveLength(1)
      expect(saved.schedules[0].cron).toBe('0 3 * * *')
      expect(saved.schedules[0].verifyAfter).toBe(true)
      expect(saved.schedules[0].enabled).toBe(true)
      expect(saved.schedules[0].nextRunAt).toBeTruthy()
    }
    // Internal retention schedule remains untouched
    expect(jobs.has(BACKUPS_RETENTION_SCHEDULE_ID)).toBe(true)
  })

  it('rejects foreign cross-module schedule IDs and duplicate IDs in PUT payload', async () => {
    const { scheduler, jobs } = buildMockScheduler()
    const foreignId = '99999999-9999-4999-8999-999999999999'
    jobs.set(foreignId, {
      id: foreignId,
      name: 'Foreign tenant job',
      scheduleType: 'cron',
      scheduleValue: '0 * * * *',
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: 'other-queue',
      targetPayload: null,
      isEnabled: true,
      sourceModule: 'other_module',
      nextRunAt: null,
    })

    const container = {
      hasRegistration: (key: string) => key === 'schedulerService',
      resolve: (key: string) => (key === 'schedulerService' ? scheduler : undefined),
    } as unknown as AppContainer

    const hijack = await saveBackupSchedules(
      container,
      [{ id: foreignId, enabled: true, preset: 'daily', cron: '0 2 * * *', timezone: 'UTC', verifyAfter: false }],
      makeConfig(true),
    )
    expect(hijack.ok).toBe(false)
    if (!hijack.ok) {
      expect(hijack.status).toBe(400)
      expect(hijack.code).toBe('invalid_schedule_id')
    }
    expect(jobs.get(foreignId)?.sourceModule).toBe('other_module')

    await seedDefaultBackupSchedules(container, makeConfig(true))
    const dup = await saveBackupSchedules(
      container,
      [
        { id: BACKUPS_DEFAULT_SCHEDULE_ID, enabled: true, preset: 'daily', cron: '0 2 * * *', timezone: 'UTC', verifyAfter: false },
        { id: BACKUPS_DEFAULT_SCHEDULE_ID, enabled: true, preset: 'weekly', cron: '0 3 * * 0', timezone: 'UTC', verifyAfter: false },
      ],
      makeConfig(true),
    )
    expect(dup.ok).toBe(false)
    if (!dup.ok) {
      expect(dup.status).toBe(400)
      expect(dup.code).toBe('duplicate_schedule_id')
    }
  })
})

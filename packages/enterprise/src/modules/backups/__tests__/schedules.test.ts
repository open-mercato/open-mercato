import { OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { PUT } from '../api/schedules/route'
import { authorizeBackupsRequest, runBackupsMutationGuards, type BackupsRequestContext } from '../lib/authorization'
import { resolveBackupConfig, type ResolvedBackupConfig } from '../lib/config'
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

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (em: { find: (where: unknown) => unknown }, _entity: unknown, where: unknown) => em.find(where),
}))

jest.mock('../lib/config', () => ({
  ...jest.requireActual('../lib/config'),
  resolveBackupConfig: jest.fn(),
}))

jest.mock('../lib/authorization', () => ({
  BACKUPS_SCHEDULE_RESOURCE_KIND: 'backups.schedule',
  authorizeBackupsRequest: jest.fn(),
  backupsApiError: (code: string, status: number) => Response.json({ code }, { status }),
  backupsJsonResponse: (body: unknown, init?: ResponseInit) => Response.json(body, init),
  runBackupsMutationGuards: jest.fn(),
}))

function buildMockScheduler() {
  const jobs = new Map<string, ScheduledJobLike>()
  const syncQueue = jest.fn()
  let txJobs: Map<string, ScheduledJobLike> | null = null
  let timestamp = Date.parse('2026-12-08T02:00:00.000Z')
  const tx = {
    execute: jest.fn(async () => undefined),
    find: (where: { id: { $in?: string[]; $ne?: string }; targetQueue?: string }) => {
      const includedIds = where.id.$in
      return [...(txJobs?.values() ?? [])].filter((job) =>
        includedIds
          ? includedIds.includes(job.id)
          : job.sourceModule === 'backups' && job.scopeType === 'system' &&
            job.targetQueue === where.targetQueue && job.id !== where.id.$ne,
      )
    },
    count: async (_entity: unknown, where: { id: string }) => Number(txJobs?.has(where.id)),
    remove: (job: ScheduledJobLike) => txJobs?.delete(job.id),
    flush: async () => undefined,
  }
  const em = {
    fork: () => em,
    transactional: async <Result>(work: (manager: typeof tx) => Promise<Result>) => {
      txJobs = new Map(jobs)
      try {
        const result = await work(tx)
        jobs.clear()
        for (const [id, job] of txJobs) jobs.set(id, job)
        return result
      } finally {
        txJobs = null
      }
    },
  }
  const register: SchedulerServiceLike['register'] = async (registration, options) => {
    const destination = options?.em ? txJobs : jobs
    if (!destination) throw new Error('[internal] missing schedule transaction')
    destination.set(registration.id, {
      id: registration.id,
      name: registration.name,
      scopeType: registration.scopeType,
      scheduleType: registration.scheduleType,
      scheduleValue: registration.scheduleValue,
      timezone: registration.timezone ?? 'UTC',
      targetType: registration.targetType,
      targetQueue: registration.targetQueue ?? null,
      targetPayload: (registration.targetPayload as Record<string, unknown>) ?? null,
      isEnabled: registration.isEnabled ?? true,
      sourceType: registration.sourceType ?? 'module',
      sourceModule: registration.sourceModule ?? 'backups',
      nextRunAt: new Date('2026-12-09T02:00:00.000Z'),
      updatedAt: new Date(++timestamp),
    })
    options?.afterCommit?.(async () => {
      if (txJobs) throw new Error('[internal] scheduler sync ran before commit')
      syncQueue(registration.id)
    })
  }
  const scheduler = {
    register: jest.fn(register),
    async findByModule(moduleId: string) {
      return Array.from(jobs.values()).filter((job) => job.sourceModule === moduleId)
    },
    async exists(id: string) {
      return jobs.has(id)
    },
  } satisfies SchedulerServiceLike
  const container = {
    hasRegistration: (key: string) => key === 'schedulerService' || key === 'em',
    resolve: (key: string) => (key === 'schedulerService' ? scheduler : em),
  } as unknown as AppContainer
  return { container, scheduler, jobs, syncQueue }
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
    expect(inferBackupPreset('0 3 * * 1')).toBe('custom')
    expect(inferBackupPreset('0 2,17 * * *')).toBe('custom')
    expect(inferBackupPreset('0 */12 * * *')).toBe('custom')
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
    const { container, jobs } = buildMockScheduler()

    const first = await seedDefaultBackupSchedules(container, makeConfig(false))
    expect(first).toEqual({ seededDefault: true, seededRetention: true })
    expect(jobs.get(BACKUPS_DEFAULT_SCHEDULE_ID)?.isEnabled).toBe(false)
    expect(jobs.get(BACKUPS_RETENTION_SCHEDULE_ID)?.isEnabled).toBe(true)

    // Re-running does not overwrite
    const second = await seedDefaultBackupSchedules(container, makeConfig(true))
    expect(second).toEqual({ seededDefault: false, seededRetention: false })
  })

  it('refuses enabling schedules when unconfigured and saves valid schedules when configured', async () => {
    const { container, jobs } = buildMockScheduler()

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
    const { container, jobs } = buildMockScheduler()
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

  it('rejects a stale second save and a stale first save', async () => {
    const { container, jobs } = buildMockScheduler()
    const config = makeConfig(true)
    const input = {
      id: BACKUPS_DEFAULT_SCHEDULE_ID, enabled: true, preset: 'daily', cron: '0 2 * * *',
      timezone: 'UTC', verifyAfter: false,
    } as const
    const initial = [{ id: BACKUPS_DEFAULT_SCHEDULE_ID, updatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION }]
    await expect(saveBackupSchedules(container, [input], config, initial)).resolves.toMatchObject({ ok: true })
    await expect(saveBackupSchedules(container, [{ ...input, enabled: false }], config, initial))
      .resolves.toMatchObject({ ok: false, status: 409, code: 'optimistic_lock_conflict' })

    const listed = await listBackupSchedules(container, config)
    const expected = listed.schedules.map(({ id, updatedAt }) => ({ id, updatedAt }))
    await expect(saveBackupSchedules(container, [{ ...input, cron: '0 3 * * *' }], config, expected))
      .resolves.toMatchObject({ ok: true })
    await expect(saveBackupSchedules(container, [{ ...input, enabled: false }], config, expected))
      .resolves.toMatchObject({ ok: false, status: 409, code: 'optimistic_lock_conflict' })
    expect(jobs.get(input.id)).toMatchObject({ isEnabled: true, scheduleValue: '0 3 * * *' })
  })

  it('prevents a stale collection write from deleting a newly added schedule', async () => {
    const { container, jobs } = buildMockScheduler()
    const config = makeConfig(true)
    await seedDefaultBackupSchedules(container, config)
    const initial = await listBackupSchedules(container, config)
    const expected = initial.schedules.map(({ id, updatedAt }) => ({ id, updatedAt }))
    const first = {
      id: BACKUPS_DEFAULT_SCHEDULE_ID, enabled: true, preset: 'daily', cron: '0 2 * * *',
      timezone: 'UTC', verifyAfter: false,
    } as const
    const second = { ...first, id: undefined, cron: '0 3 * * *' }
    await expect(saveBackupSchedules(container, [first, second], config, expected)).resolves.toMatchObject({ ok: true })
    await expect(saveBackupSchedules(container, [first], config, expected))
      .resolves.toMatchObject({ ok: false, status: 409, code: 'optimistic_lock_conflict' })
    expect(jobs.size).toBe(3)
  })

  it('rolls back earlier writes and skips queue sync if a registration fails', async () => {
    const { container, jobs, scheduler, syncQueue } = buildMockScheduler()
    const config = makeConfig(true)
    await seedDefaultBackupSchedules(container, config)
    const register = scheduler.register.getMockImplementation()
    scheduler.register.mockImplementation(async (registration, options) => {
      if (registration.id !== BACKUPS_DEFAULT_SCHEDULE_ID) throw new Error('[internal] injected registration failure')
      await register?.(registration, options)
    })
    const first = {
      id: BACKUPS_DEFAULT_SCHEDULE_ID, enabled: true, preset: 'daily', cron: '0 3 * * *',
      timezone: 'UTC', verifyAfter: false,
    } as const
    await expect(saveBackupSchedules(container, [first, { ...first, id: undefined }], config))
      .rejects.toThrow('injected registration failure')
    expect(jobs.get(BACKUPS_DEFAULT_SCHEDULE_ID)?.scheduleValue).toBe('0 2 * * *')
    expect(jobs.size).toBe(2)
    expect(syncQueue).not.toHaveBeenCalled()
  })

  it('persists the guard-rewritten schedule and invokes its after-success hook', async () => {
    const { container, jobs, syncQueue } = buildMockScheduler()
    const config = makeConfig(true)
    const authorize = jest.mocked(authorizeBackupsRequest)
    authorize.mockResolvedValue({
      ok: true,
      ctx: { container } as BackupsRequestContext,
    })
    jest.mocked(resolveBackupConfig).mockResolvedValue(config)

    const input = {
      id: BACKUPS_DEFAULT_SCHEDULE_ID, enabled: true, preset: 'daily', cron: '0 2 * * *',
      timezone: 'UTC', verifyAfter: false,
    }
    const afterSuccess = jest.fn(async () => undefined)
    jest.mocked(runBackupsMutationGuards).mockResolvedValue({
      ok: true,
      payload: { schedules: [{ ...input, enabled: false }] },
      afterSuccess,
    })
    const response = await PUT(new Request('http://localhost/api/backups/schedules', {
      method: 'PUT',
      body: JSON.stringify({ schedules: [input] }),
    }))

    expect(response.status).toBe(200)
    expect(jobs.get(input.id)?.isEnabled).toBe(false)
    expect(syncQueue).toHaveBeenCalledWith(input.id)
    expect(afterSuccess).toHaveBeenCalledTimes(1)
  })

})

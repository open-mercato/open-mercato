import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import { RETENTION_PRUNE_QUEUE } from '@open-mercato/shared/lib/retention/prune'
import {
  DEFAULT_RETENTION_SCHEDULE_CRON,
  DEFAULT_RETENTION_SCHEDULE_TIMEZONE,
  stableScheduleUuid,
} from '@open-mercato/shared/lib/retention/schedule'
import {
  AI_ASSISTANT_MODULE_ID,
  AI_ASSISTANT_RETENTION_SCHEDULE_KEY,
} from '../lib/retention'
import { setup } from '../setup'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

interface StoredSchedule {
  id: string
  isEnabled: boolean
  registration: Record<string, unknown>
}

function makeContainer() {
  const store = new Map<string, StoredSchedule>()
  const register = jest.fn(async (registration: Record<string, unknown>) => {
    const id = String(registration.id)
    const existing = store.get(id)
    const isEnabled =
      typeof registration.isEnabled === 'boolean'
        ? registration.isEnabled
        : (existing?.isEnabled ?? true)
    store.set(id, { id, isEnabled, registration })
  })
  return {
    store,
    register,
    container: {
      hasRegistration(name: string) {
        return name === 'schedulerService'
      },
      resolve(name: string) {
        if (name !== 'schedulerService') throw new Error(`unexpected registration: ${name}`)
        return { register }
      },
    },
  }
}

describe('ai_assistant setup schedules', () => {
  it('reports schedule failures without aborting seeding when telemetry throws', async () => {
    const failure = new Error('[internal] schedule unavailable')
    const { container, register } = makeContainer()
    register.mockRejectedValueOnce(failure)
    const reporter = jest.fn(() => { throw new Error('[internal] telemetry unavailable') })
    const unregister = registerTelemetryErrorReporter(reporter)
    try {
      await setup.seedDefaults?.({ container } as never)
      expect(register).toHaveBeenCalledTimes(4)
      expect(reporter).toHaveBeenCalledWith(failure, { module: 'ai_assistant', code: 'ai_assistant.schedule_registration_failed' })
    } finally {
      unregister()
    }
  })

  it('registers all four module schedules with uuid ids and preserves existing queues', async () => {
    const { container, register } = makeContainer()

    await setup.seedDefaults?.({ container } as never)

    expect(register).toHaveBeenCalledTimes(4)
    const calls = register.mock.calls.map(([registration]) => registration)
    const ids = calls.map((registration) => String(registration.id))

    expect(ids).toHaveLength(4)
    expect(new Set(ids).size).toBe(4)
    expect(ids).not.toContain('ai_assistant:pending-action-cleanup')
    expect(ids).not.toContain('ai_assistant:token-usage-prune')
    expect(ids).not.toContain('ai_assistant:agent-run-prune')
    expect(ids).not.toContain(AI_ASSISTANT_RETENTION_SCHEDULE_KEY)
    expect(ids.every((id) => UUID_RE.test(id))).toBe(true)

    const queues = calls.map((registration) => registration.targetQueue)
    expect(queues).toEqual([
      'ai-pending-action-cleanup',
      'ai-token-usage-prune',
      'ai-agent-run-prune',
      RETENTION_PRUNE_QUEUE,
    ])
  })

  it('registers ai_assistant:retention-prune as a daily UTC cron without isEnabled and preserves admin-disabled state', async () => {
    const { container, register, store } = makeContainer()
    const retentionScheduleId = stableScheduleUuid(AI_ASSISTANT_RETENTION_SCHEDULE_KEY)

    await setup.seedDefaults?.({ container } as never)

    const retentionCall = register.mock.calls
      .map(([registration]) => registration)
      .find((registration) => registration.id === retentionScheduleId)
    expect(retentionCall).toBeDefined()
    expect(retentionCall).toEqual(
      expect.objectContaining({
        id: retentionScheduleId,
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: DEFAULT_RETENTION_SCHEDULE_CRON,
        timezone: DEFAULT_RETENTION_SCHEDULE_TIMEZONE,
        targetType: 'queue',
        targetQueue: RETENTION_PRUNE_QUEUE,
        targetPayload: { module: AI_ASSISTANT_MODULE_ID },
        sourceType: 'module',
        sourceModule: AI_ASSISTANT_MODULE_ID,
      }),
    )
    expect('isEnabled' in (retentionCall ?? {})).toBe(false)
    expect(store.get(retentionScheduleId)?.isEnabled).toBe(true)

    // Simulate an administrator disabling the operational retention schedule.
    store.get(retentionScheduleId)!.isEnabled = false

    // Subsequent tenant seedDefaults must keep the schedule disabled.
    await setup.seedDefaults?.({ container } as never)
    expect(store.get(retentionScheduleId)?.isEnabled).toBe(false)
  })

  it('uses ensureModuleSchedule for the three AI Assistant system schedules when available (#11109)', async () => {
    const ensureModuleSchedule = jest.fn(async () => {})
    const register = jest.fn(async () => {})
    const container = {
      hasRegistration(name: string) {
        return name === 'schedulerService'
      },
      resolve(name: string) {
        if (name !== 'schedulerService') throw new Error(`unexpected registration: ${name}`)
        return { ensureModuleSchedule, register }
      },
    }

    await setup.seedDefaults?.({ container } as never)

    expect(ensureModuleSchedule).toHaveBeenCalledTimes(3)
    expect(ensureModuleSchedule.mock.calls.map(([r]) => (r as Record<string, unknown>).targetQueue)).toEqual([
      'ai-pending-action-cleanup',
      'ai-token-usage-prune',
      'ai-agent-run-prune',
    ])
    // Retention schedule continues through register() without isEnabled.
    expect(register).toHaveBeenCalledTimes(1)
    expect((register.mock.calls[0][0] as Record<string, unknown>).targetQueue).toBe(RETENTION_PRUNE_QUEUE)
  })
})

const reportErrorMock = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
}))

import { z } from 'zod'
import {
  CONTACTS_IMPORT_RETENTION_SCHEDULE_CRON,
  contactsImportRetentionScheduleId,
  ensureContactsImportRetentionSchedule,
} from '../contacts-import-retention-schedule'
import { CONTACTS_IMPORT_RETENTION_QUEUE } from '../contacts-import-queue'

const SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}
const OTHER_ORGANIZATION = { ...SCOPE, organizationId: '33333333-3333-4333-8333-333333333333' }

function createContainer(schedulerService: unknown) {
  return {
    resolve: jest.fn((name: string) => {
      if (name === 'schedulerService' && schedulerService !== undefined) return schedulerService
      const error = new Error(`Could not resolve '${name}'.`)
      error.name = 'AwilixResolutionError'
      throw error
    }),
  }
}

function createScheduler(existing: Set<string> = new Set()) {
  const scheduler = {
    exists: jest.fn(async (id: string) => existing.has(id)),
    register: jest.fn(async (registration: { id: string }) => {
      existing.add(registration.id)
    }),
  }
  return scheduler
}

describe('contactsImportRetentionScheduleId', () => {
  it('is deterministic per tenant and organization', () => {
    expect(contactsImportRetentionScheduleId(SCOPE)).toBe(contactsImportRetentionScheduleId({ ...SCOPE }))
    expect(contactsImportRetentionScheduleId(SCOPE)).not.toBe(contactsImportRetentionScheduleId(OTHER_ORGANIZATION))
  })

  it('passes the strict RFC 4122 validator as well as the scheduler guid validators', () => {
    const id = contactsImportRetentionScheduleId(SCOPE)
    expect(z.uuid().safeParse(id).success).toBe(true)
    expect(z.guid().safeParse(id).success).toBe(true)
    expect(z.string().uuid().safeParse(id).success).toBe(true)
    expect(id[14]).toBe('5')
    expect(['8', '9', 'a', 'b']).toContain(id[19])
  })
})

describe('ensureContactsImportRetentionSchedule', () => {
  beforeEach(() => {
    reportErrorMock.mockReset()
  })

  it('registers a module-owned daily queue schedule for the organization the first time', async () => {
    const scheduler = createScheduler()

    expect(await ensureContactsImportRetentionSchedule(createContainer(scheduler), SCOPE)).toBe('registered')

    expect(scheduler.exists).toHaveBeenCalledWith(contactsImportRetentionScheduleId(SCOPE))
    expect(scheduler.register).toHaveBeenCalledWith(expect.objectContaining({
      id: contactsImportRetentionScheduleId(SCOPE),
      scopeType: 'organization',
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
      scheduleType: 'cron',
      scheduleValue: CONTACTS_IMPORT_RETENTION_SCHEDULE_CRON,
      targetType: 'queue',
      targetQueue: CONTACTS_IMPORT_RETENTION_QUEUE,
      targetPayload: { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId },
      sourceType: 'module',
      sourceModule: 'channel_ms365',
      isEnabled: true,
    }))
  })

  it('is idempotent: a second upsert finds the schedule and does not register again', async () => {
    const scheduler = createScheduler()
    const container = createContainer(scheduler)

    expect(await ensureContactsImportRetentionSchedule(container, SCOPE)).toBe('registered')
    expect(await ensureContactsImportRetentionSchedule(container, SCOPE)).toBe('exists')

    expect(scheduler.register).toHaveBeenCalledTimes(1)
  })

  it('respects a schedule an administrator disabled or deleted (exists counts it)', async () => {
    const scheduler = createScheduler(new Set([contactsImportRetentionScheduleId(SCOPE)]))

    expect(await ensureContactsImportRetentionSchedule(createContainer(scheduler), SCOPE)).toBe('exists')
    expect(scheduler.register).not.toHaveBeenCalled()
  })

  it('returns unavailable when the scheduler module is not registered', async () => {
    expect(await ensureContactsImportRetentionSchedule(createContainer(undefined), SCOPE)).toBe('unavailable')
    expect(reportErrorMock).not.toHaveBeenCalled()
  })

  it('reports and swallows scheduler failures', async () => {
    const scheduler = createScheduler()
    scheduler.register.mockRejectedValueOnce(new Error('active schedule limit reached'))

    expect(await ensureContactsImportRetentionSchedule(createContainer(scheduler), SCOPE)).toBe('failed')
    expect(reportErrorMock).toHaveBeenCalledWith(expect.any(Error), {
      module: 'channel_ms365',
      code: 'channel_ms365.contacts_retention_schedule_failed',
    })
  })

  it('reports a scheduler that fails to construct instead of treating it as absent', async () => {
    const container = {
      resolve: jest.fn(() => {
        throw new Error('scheduler construction failed')
      }),
    }

    expect(await ensureContactsImportRetentionSchedule(container, SCOPE)).toBe('failed')
    expect(reportErrorMock).toHaveBeenCalledTimes(1)
  })
})

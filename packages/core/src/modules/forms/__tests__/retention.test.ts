import {
  stableScheduleUuid,
  type RetentionScheduleContainer,
} from '@open-mercato/shared/lib/retention/schedule'
import { resetRetentionWindowWarnings } from '@open-mercato/shared/lib/retention/windows'
import {
  decideRetention,
  DEFAULT_FORMS_ACCESS_AUDIT_RETENTION_DAYS,
  FORMS_ACCESS_AUDIT_RETENTION_ENV_VAR,
  FORMS_MODULE_ID,
  FORMS_RETENTION_PURGE_QUEUE,
  FORMS_RETENTION_SCHEDULE_KEY,
  FORMS_SUBMISSION_RETENTION_ENABLED_ENV_VAR,
  formsRetentionPurgeCoalesceKey,
  parseFormsRetentionPurgePayload,
  readFormsAccessAuditRetentionDays,
  readFormsSubmissionRetentionEnabled,
  registerFormsRetentionSchedule,
  registerRetentionSchedules,
} from '../lib/retention'

const NOW = new Date('2026-05-21T00:00:00Z')
const ORG_ID = '00000000-0000-0000-0000-000000000001'
const TENANT_ID = '00000000-0000-0000-0000-000000000002'

function daysAgo(days: number): Date {
  return new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000)
}

describe('decideRetention', () => {
  it('keeps submissions forever when retentionDays is null (disabled by default)', () => {
    const decision = decideRetention({
      submission: {
        submittedAt: daysAgo(3650),
        updatedAt: daysAgo(3650),
        anonymizedAt: null,
        erasedAt: null,
      },
      retentionDays: null,
      now: NOW,
    })
    expect(decision.eligible).toBe(false)
    expect(decision.reason).toBe('no_retention_policy')
  })

  it('treats non-positive retentionDays as keep-forever (fail-safe)', () => {
    for (const retentionDays of [0, -5]) {
      const decision = decideRetention({
        submission: {
          submittedAt: daysAgo(1000),
          updatedAt: daysAgo(1000),
          anonymizedAt: null,
          erasedAt: null,
        },
        retentionDays,
        now: NOW,
      })
      expect(decision.eligible).toBe(false)
      expect(decision.reason).toBe('no_retention_policy')
    }
  })

  it('purges a submitted submission older than the window', () => {
    const decision = decideRetention({
      submission: {
        submittedAt: daysAgo(31),
        updatedAt: daysAgo(31),
        anonymizedAt: null,
        erasedAt: null,
      },
      retentionDays: 30,
      now: NOW,
    })
    expect(decision.eligible).toBe(true)
    expect(decision.reason).toBe('expired')
    expect(decision.referenceAt).toEqual(daysAgo(31))
  })

  it('keeps a submission still inside the window', () => {
    const decision = decideRetention({
      submission: {
        submittedAt: daysAgo(10),
        updatedAt: daysAgo(10),
        anonymizedAt: null,
        erasedAt: null,
      },
      retentionDays: 30,
      now: NOW,
    })
    expect(decision.eligible).toBe(false)
    expect(decision.reason).toBe('within_window')
  })

  it('uses updatedAt as the age anchor for drafts (no submittedAt)', () => {
    const expired = decideRetention({
      submission: {
        submittedAt: null,
        updatedAt: daysAgo(40),
        anonymizedAt: null,
        erasedAt: null,
      },
      retentionDays: 30,
      now: NOW,
    })
    expect(expired.eligible).toBe(true)
    expect(expired.referenceAt).toEqual(daysAgo(40))

    const fresh = decideRetention({
      submission: {
        submittedAt: null,
        updatedAt: daysAgo(5),
        anonymizedAt: null,
        erasedAt: null,
      },
      retentionDays: 30,
      now: NOW,
    })
    expect(fresh.eligible).toBe(false)
    expect(fresh.reason).toBe('within_window')
  })

  it('keeps previously sensitive-only anonymized submissions eligible until fully erased', () => {
    const decision = decideRetention({
      submission: {
        submittedAt: daysAgo(100),
        updatedAt: daysAgo(100),
        anonymizedAt: daysAgo(50),
        erasedAt: null,
      },
      retentionDays: 30,
      now: NOW,
    })
    expect(decision.eligible).toBe(true)
    expect(decision.reason).toBe('expired')
  })

  it('never re-purges a submission with erasedAt set (idempotency)', () => {
    const decision = decideRetention({
      submission: {
        submittedAt: daysAgo(1000),
        updatedAt: daysAgo(1000),
        anonymizedAt: daysAgo(100),
        erasedAt: daysAgo(100),
      },
      retentionDays: 30,
      now: NOW,
    })
    expect(decision.eligible).toBe(false)
    expect(decision.reason).toBe('already_erased')
  })
})

describe('forms retention payload and environment helpers', () => {
  beforeEach(() => {
    resetRetentionWindowWarnings()
  })

  it('accepts {} and scheduler-wrapped system payloads', () => {
    expect(parseFormsRetentionPurgePayload({})).toEqual({ kind: 'system' })
    expect(
      parseFormsRetentionPurgePayload({
        tenantId: null,
        organizationId: null,
        _idempotencyKey: 'sched-run-1',
      }),
    ).toEqual({ kind: 'system' })
  })

  it('accepts valid scoped payloads and clamps batchSize', () => {
    expect(
      parseFormsRetentionPurgePayload({
        scope: { organizationId: ORG_ID, tenantId: TENANT_ID },
        batchSize: 5000,
      }),
    ).toEqual({
      kind: 'scoped',
      scope: { organizationId: ORG_ID, tenantId: TENANT_ID },
      batchSize: 1000,
    })
  })

  it('rejects partial, empty, malformed, or unexpected payloads', () => {
    const invalidPayloads: unknown[] = [
      undefined,
      null,
      'invalid',
      { scope: {} },
      { scope: { organizationId: ORG_ID } },
      { scope: { tenantId: TENANT_ID } },
      { scope: { organizationId: '', tenantId: TENANT_ID } },
      { scope: { organizationId: 'not-a-uuid', tenantId: TENANT_ID } },
      { tenantId: TENANT_ID },
      { organizationId: ORG_ID },
      { extra: true },
      { scope: { organizationId: ORG_ID, tenantId: TENANT_ID }, batchSize: 0 },
    ]
    for (const payload of invalidPayloads) {
      expect(() => parseFormsRetentionPurgePayload(payload)).toThrow()
    }
  })

  it('parses OM_FORMS_SUBMISSION_RETENTION_ENABLED with default true', () => {
    expect(readFormsSubmissionRetentionEnabled({ env: {} })).toBe(true)
    expect(
      readFormsSubmissionRetentionEnabled({
        env: { [FORMS_SUBMISSION_RETENTION_ENABLED_ENV_VAR]: 'false' },
      }),
    ).toBe(false)
    expect(
      readFormsSubmissionRetentionEnabled({
        env: { [FORMS_SUBMISSION_RETENTION_ENABLED_ENV_VAR]: '0' },
      }),
    ).toBe(false)
    expect(
      readFormsSubmissionRetentionEnabled({
        env: { [FORMS_SUBMISSION_RETENTION_ENABLED_ENV_VAR]: 'true' },
      }),
    ).toBe(true)
  })

  it('parses OM_FORMS_FORMS_FORM_ACCESS_AUDIT_RETENTION_DAYS with 365 default and 0 opt-off', () => {
    const warn = jest.fn()
    expect(readFormsAccessAuditRetentionDays({ env: {}, logger: { warn } })).toBe(
      DEFAULT_FORMS_ACCESS_AUDIT_RETENTION_DAYS,
    )
    expect(
      readFormsAccessAuditRetentionDays({
        env: { [FORMS_ACCESS_AUDIT_RETENTION_ENV_VAR]: '0' },
        logger: { warn },
      }),
    ).toBeNull()
    expect(
      readFormsAccessAuditRetentionDays({
        env: { [FORMS_ACCESS_AUDIT_RETENTION_ENV_VAR]: '90' },
        logger: { warn },
      }),
    ).toBe(90)
    expect(
      readFormsAccessAuditRetentionDays({
        env: { [FORMS_ACCESS_AUDIT_RETENTION_ENV_VAR]: 'garbage' },
        logger: { warn },
      }),
    ).toBe(DEFAULT_FORMS_ACCESS_AUDIT_RETENTION_DAYS)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ envVar: FORMS_ACCESS_AUDIT_RETENTION_ENV_VAR }),
    )
  })

  it('builds stable coalesce keys for system and scoped payloads', () => {
    expect(formsRetentionPurgeCoalesceKey({})).toBe(FORMS_RETENTION_PURGE_QUEUE)
    expect(
      formsRetentionPurgeCoalesceKey({
        scope: { organizationId: ORG_ID, tenantId: TENANT_ID },
      }),
    ).toBe(`${FORMS_RETENTION_PURGE_QUEUE}:${TENANT_ID}:${ORG_ID}`)
    expect(formsRetentionPurgeCoalesceKey({ scope: { organizationId: ORG_ID } } as never)).toBeNull()
  })

  it('registers system daily schedule without isEnabled and exports registerRetentionSchedules alias', async () => {
    expect(registerRetentionSchedules).toBe(registerFormsRetentionSchedule)

    const register = jest.fn(async () => undefined)
    const afterCommit = jest.fn()
    const container: RetentionScheduleContainer = {
      hasRegistration: (name) => name === 'schedulerService',
      resolve: <T,>() => ({ register }) as unknown as T,
    }

    const result = await registerFormsRetentionSchedule(container, { afterCommit })
    expect(result).toEqual({
      registered: true,
      scheduleId: stableScheduleUuid(FORMS_RETENTION_SCHEDULE_KEY),
      key: FORMS_RETENTION_SCHEDULE_KEY,
      queue: FORMS_RETENTION_PURGE_QUEUE,
    })
    expect(register).toHaveBeenCalledWith(
      expect.objectContaining({
        id: stableScheduleUuid(FORMS_RETENTION_SCHEDULE_KEY),
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: '0 3 * * *',
        timezone: 'UTC',
        targetType: 'queue',
        targetQueue: FORMS_RETENTION_PURGE_QUEUE,
        targetPayload: {},
        sourceType: 'module',
        sourceModule: FORMS_MODULE_ID,
      }),
      { afterCommit },
    )
    expect('isEnabled' in (register.mock.calls[0][0] as Record<string, unknown>)).toBe(false)

    const unavailable = await registerFormsRetentionSchedule({
      hasRegistration: () => false,
      resolve: jest.fn(),
    })
    expect(unavailable.registered).toBe(false)
    expect(unavailable.reason).toBe('scheduler_unavailable')
  })
})

import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals'
import { createHash } from 'node:crypto'
import { CronExpressionParser } from 'cron-parser'
import {
  MAX_CRON_EXPRESSION_LENGTH,
  MAX_CRON_FIELD_LIST_ITEMS,
} from '../../lib/cronParser'
import {
  scheduleCreateSchema,
  scheduleUpdateSchema,
  scheduleDeleteSchema,
  scheduleListQuerySchema,
  scheduleTriggerSchema,
  scheduleRunsQuerySchema,
} from '../validators'
import { registerCommand } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler } from '@open-mercato/shared/lib/commands/types'
import {
  clearSchedulerSafeCommandsForTests,
  registerSchedulerSafeCommands,
} from '../../lib/scheduler-safe-commands'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'

// Register test commands for validation tests
const testCommand: CommandHandler<unknown, { ok: boolean }> = {
  id: 'test.command.for.validators',
  async execute() {
    return { ok: true }
  },
}

const schedulableTestCommand: CommandHandler<unknown, { ok: boolean }> = {
  id: 'test.command.schedulable',
  async execute() {
    return { ok: true }
  },
}

beforeAll(() => {
  clearSchedulerSafeCommandsForTests()
  registerCommand(testCommand)
  registerCommand(schedulableTestCommand)
  registerSchedulerSafeCommands([
    {
      commandId: 'test.command.schedulable',
      requiredFeatures: ['scheduler.jobs.manage'],
    },
  ])
  // Queue targets are only valid when their worker opted into scheduling
  // (`schedulerSafe: true`). Seed one safe queue so schema tests can exercise
  // queue-target validation (#5213).
  registerModules([
    {
      id: 'test_module',
      workers: [
        {
          id: 'test_module:workers:safe',
          queue: 'test',
          concurrency: 1,
          schedulerSafe: true,
          handler: async () => {},
        },
      ],
    },
  ] as never)
})

afterAll(() => {
  ;(globalThis as Record<string, unknown>).__openMercatoModulesRegistry__ = null
})

const tenantId = '123e4567-e89b-12d3-a456-426614174000'
const organizationId = '123e4567-e89b-12d3-a456-426614174001'

describe('scheduleCreateSchema', () => {
  describe('valid schedules', () => {
    it.each([
      ['Invalid/Place', 'scheduler.error.invalid_timezone'],
      ['a'.repeat(101), 'scheduler.error.timezone_too_long'],
    ])('provides localizable timezone errors for %s', (timezone, i18nKey) => {
      const result = scheduleCreateSchema.safeParse({
        name: 'Schedule', scopeType: 'system', targetType: 'queue', targetQueue: 'scheduler-test',
        scheduleType: 'cron', scheduleValue: '0 0 * * *', timezone,
      })
      expect(result.error?.issues).toContainEqual(expect.objectContaining({
        path: ['timezone'],
        params: { i18nKey, i18nFallback: expect.any(String) },
      }))
    })

    it.each([
      { scheduleType: 'cron', scheduleValue: '0 0 31 2 *', timezone: 'UTC' },
      { scheduleType: 'cron', scheduleValue: '0 0 * * *', timezone: 'Invalid/Place' },
      { scheduleType: 'interval', scheduleValue: '999999999d', timezone: 'UTC' },
    ])('refuses unschedulable input (%#)', (values) => {
      const parsed = scheduleCreateSchema.safeParse({
        name: 'Schedule', scopeType: 'system', targetType: 'queue', targetQueue: 'scheduler-test', ...values,
      })
      expect(parsed.success).toBe(false)
      expect(parsed.error?.issues.some((issue) => ['scheduleValue', 'timezone'].includes(String(issue.path[0])))).toBe(true)
    })

    it('should accept valid system-scoped cron schedule with queue target', () => {
      const result = scheduleCreateSchema.parse({
        name: 'Daily backup',
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: '0 0 * * *',
        timezone: 'UTC',
        targetType: 'queue',
        targetQueue: 'test',
        isEnabled: true,
      })

      expect(result.name).toBe('Daily backup')
      expect(result.scopeType).toBe('system')
      expect(result.scheduleType).toBe('cron')
      expect(result.targetType).toBe('queue')
      expect(result.targetQueue).toBe('test')
    })

    it('should accept valid organization-scoped interval schedule with command target', () => {
      const result = scheduleCreateSchema.parse({
        name: 'Hourly sync',
        scopeType: 'organization',
        organizationId,
        tenantId,
        scheduleType: 'interval',
        scheduleValue: '1h',
        timezone: 'America/New_York',
        targetType: 'command',
        targetCommand: 'test.command.schedulable',
        targetPayload: { foo: 'bar' },
        isEnabled: true,
      })

      expect(result.name).toBe('Hourly sync')
      expect(result.scopeType).toBe('organization')
      expect(result.organizationId).toBe(organizationId)
      expect(result.tenantId).toBe(tenantId)
      expect(result.scheduleType).toBe('interval')
      expect(result.scheduleValue).toBe('1h')
      expect(result.targetType).toBe('command')
      expect(result.targetCommand).toBe('test.command.schedulable')
    })

    it('should accept valid tenant-scoped schedule', () => {
      const result = scheduleCreateSchema.parse({
        name: 'Tenant cleanup',
        scopeType: 'tenant',
        tenantId,
        scheduleType: 'interval',
        scheduleValue: '15m',
        targetType: 'queue',
        targetQueue: 'test',
      })

      expect(result.scopeType).toBe('tenant')
      expect(result.tenantId).toBe(tenantId)
      expect(result.organizationId).toBeUndefined()
    })

    it('should apply default values', () => {
      const result = scheduleCreateSchema.parse({
        name: 'Test schedule',
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: '0 * * * *',
        targetType: 'queue',
        targetQueue: 'test',
      })

      expect(result.timezone).toBe('UTC')
      expect(result.isEnabled).toBe(true)
    })

    it('should accept various cron expressions', () => {
      const validCronExpressions = [
        '0 0 * * *',        // Daily at midnight
        '*/5 * * * *',      // Every 5 minutes
        '0 9-17 * * 1-5',   // Weekdays 9am-5pm
        '0 0 1 * *',        // First day of month
        '0 0 * * 0',        // Every Sunday
      ]

      validCronExpressions.forEach(scheduleValue => {
        const result = scheduleCreateSchema.parse({
          name: 'Test',
          scopeType: 'system',
          scheduleType: 'cron',
          scheduleValue,
          targetType: 'queue',
          targetQueue: 'test',
        })

        expect(result.scheduleValue).toBe(scheduleValue)
      })
    })

    it('should accept various interval formats', () => {
      const validIntervals = [
        '60s',  // 60 seconds
        '1m',   // 1 minute
        '15m',  // 15 minutes
        '2h',   // 2 hours
        '1d',   // 1 day
      ]

      validIntervals.forEach(scheduleValue => {
        const result = scheduleCreateSchema.parse({
          name: 'Test',
          scopeType: 'system',
          scheduleType: 'interval',
          scheduleValue,
          targetType: 'queue',
          targetQueue: 'test',
        })

        expect(result.scheduleValue).toBe(scheduleValue)
      })
    })
  })

  describe('scope validation', () => {
    it('should reject system scope with organizationId', () => {
      expect(() =>
        scheduleCreateSchema.parse({
          name: 'Invalid',
          scopeType: 'system',
          organizationId,
          scheduleType: 'cron',
          scheduleValue: '0 0 * * *',
          targetType: 'queue',
          targetQueue: 'test',
        })
      ).toThrow()
    })

    it('should reject system scope with tenantId', () => {
      expect(() =>
        scheduleCreateSchema.parse({
          name: 'Invalid',
          scopeType: 'system',
          tenantId,
          scheduleType: 'cron',
          scheduleValue: '0 0 * * *',
          targetType: 'queue',
          targetQueue: 'test',
        })
      ).toThrow()
    })

    it('should reject organization scope without organizationId', () => {
      expect(() =>
        scheduleCreateSchema.parse({
          name: 'Invalid',
          scopeType: 'organization',
          tenantId,
          scheduleType: 'cron',
          scheduleValue: '0 0 * * *',
          targetType: 'queue',
          targetQueue: 'test',
        })
      ).toThrow()
    })

    it('should reject organization scope without tenantId', () => {
      expect(() =>
        scheduleCreateSchema.parse({
          name: 'Invalid',
          scopeType: 'organization',
          organizationId,
          scheduleType: 'cron',
          scheduleValue: '0 0 * * *',
          targetType: 'queue',
          targetQueue: 'test',
        })
      ).toThrow()
    })

    it('should reject tenant scope with organizationId', () => {
      expect(() =>
        scheduleCreateSchema.parse({
          name: 'Invalid',
          scopeType: 'tenant',
          organizationId,
          tenantId,
          scheduleType: 'cron',
          scheduleValue: '0 0 * * *',
          targetType: 'queue',
          targetQueue: 'test',
        })
      ).toThrow()
    })

    it('should reject tenant scope without tenantId', () => {
      expect(() =>
        scheduleCreateSchema.parse({
          name: 'Invalid',
          scopeType: 'tenant',
          scheduleType: 'cron',
          scheduleValue: '0 0 * * *',
          targetType: 'queue',
          targetQueue: 'test',
        })
      ).toThrow()
    })
  })

  describe('target validation', () => {
    it('should reject queue target without targetQueue', () => {
      expect(() =>
        scheduleCreateSchema.parse({
          name: 'Invalid',
          scopeType: 'system',
          scheduleType: 'cron',
          scheduleValue: '0 0 * * *',
          targetType: 'queue',
        })
      ).toThrow()
    })

    it('should reject command target without targetCommand', () => {
      expect(() =>
        scheduleCreateSchema.parse({
          name: 'Invalid',
          scopeType: 'system',
          scheduleType: 'cron',
          scheduleValue: '0 0 * * *',
          targetType: 'command',
        })
      ).toThrow()
    })

    it('should reject non-existent command', () => {
      expect(() =>
        scheduleCreateSchema.parse({
          name: 'Invalid',
          scopeType: 'system',
          scheduleType: 'cron',
          scheduleValue: '0 0 * * *',
          targetType: 'command',
          targetCommand: 'this.command.does.not.exist',
        })
      ).toThrow(/Command does not exist/)
    })

    it('should reject a registered command that did not opt into scheduler execution', () => {
      expect(() =>
        scheduleCreateSchema.parse({
          name: 'Unsafe command',
          scopeType: 'system',
          scheduleType: 'cron',
          scheduleValue: '0 0 * * *',
          targetType: 'command',
          targetCommand: 'test.command.for.validators',
        })
      ).toThrow(/Command is not schedulable/)
    })
  })

  describe('schedule validation', () => {
    it('should reject invalid cron expression', () => {
      expect(() =>
        scheduleCreateSchema.parse({
          name: 'Invalid',
          scopeType: 'system',
          scheduleType: 'cron',
          scheduleValue: 'not a cron',
          targetType: 'queue',
          targetQueue: 'test',
        })
      ).toThrow(/Invalid schedule value/)
    })

    it('should reject oversized and repeated-list cron expressions without invoking cron-parser (#13917)', () => {
      const parseSpy = jest.spyOn(CronExpressionParser, 'parse')
      try {
        const tenKbRepeatedList = `${'*,'.repeat(5000)}* * * * *`
        const overMaxBoundary = `${' '.repeat(MAX_CRON_EXPRESSION_LENGTH - 8)}0 0 * * *`
        const sixtyOneItems = `${'*,'.repeat(MAX_CRON_FIELD_LIST_ITEMS)}* * * * *`

        for (const scheduleValue of [tenKbRepeatedList, overMaxBoundary, sixtyOneItems]) {
          const result = scheduleCreateSchema.safeParse({
            name: 'Oversized cron',
            scopeType: 'system',
            scheduleType: 'cron',
            scheduleValue,
            targetType: 'queue',
            targetQueue: 'test',
          })
          expect(result.success).toBe(false)
          if (!result.success) {
            expect(result.error.issues.some((issue) => issue.path.includes('scheduleValue'))).toBe(true)
          }
        }

        expect(parseSpy).not.toHaveBeenCalled()
      } finally {
        parseSpy.mockRestore()
      }
    })

    it('should reject invalid interval format - missing unit', () => {
      expect(() =>
        scheduleCreateSchema.parse({
          name: 'Invalid',
          scopeType: 'system',
          scheduleType: 'interval',
          scheduleValue: '15',
          targetType: 'queue',
          targetQueue: 'test',
        })
      ).toThrow(/Invalid schedule value/)
    })

    it('should reject invalid interval format - invalid unit', () => {
      expect(() =>
        scheduleCreateSchema.parse({
          name: 'Invalid',
          scopeType: 'system',
          scheduleType: 'interval',
          scheduleValue: '15x',
          targetType: 'queue',
          targetQueue: 'test',
        })
      ).toThrow(/Invalid schedule value/)
    })

    it('should reject invalid interval format - no number', () => {
      expect(() =>
        scheduleCreateSchema.parse({
          name: 'Invalid',
          scopeType: 'system',
          scheduleType: 'interval',
          scheduleValue: 'm',
          targetType: 'queue',
          targetQueue: 'test',
        })
      ).toThrow(/Invalid schedule value/)
    })

    it('should reject interval values below one minute', () => {
      const subMinuteIntervals = ['0s', '1s', '59s', '0m']

      subMinuteIntervals.forEach(scheduleValue => {
        expect(() =>
          scheduleCreateSchema.parse({
            name: 'Invalid',
            scopeType: 'system',
            scheduleType: 'interval',
            scheduleValue,
            targetType: 'queue',
            targetQueue: 'test',
          })
        ).toThrow(/Invalid schedule value/)
      })
    })
  })

  describe('field constraints', () => {
    it('should reject empty name', () => {
      expect(() =>
        scheduleCreateSchema.parse({
          name: '',
          scopeType: 'system',
          scheduleType: 'cron',
          scheduleValue: '0 0 * * *',
          targetType: 'queue',
          targetQueue: 'test',
        })
      ).toThrow()
    })

    it('should reject name exceeding 200 characters', () => {
      expect(() =>
        scheduleCreateSchema.parse({
          name: 'a'.repeat(201),
          scopeType: 'system',
          scheduleType: 'cron',
          scheduleValue: '0 0 * * *',
          targetType: 'queue',
          targetQueue: 'test',
        })
      ).toThrow()
    })

    it('should accept name with exactly 200 characters', () => {
      const result = scheduleCreateSchema.parse({
        name: 'a'.repeat(200),
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: '0 0 * * *',
        targetType: 'queue',
        targetQueue: 'test',
      })

      expect(result.name.length).toBe(200)
    })

    it('should reject description exceeding 500 characters', () => {
      expect(() =>
        scheduleCreateSchema.parse({
          name: 'Test',
          description: 'a'.repeat(501),
          scopeType: 'system',
          scheduleType: 'cron',
          scheduleValue: '0 0 * * *',
          targetType: 'queue',
          targetQueue: 'test',
        })
      ).toThrow()
    })
  })
})

describe('scheduleUpdateSchema', () => {
  const scheduleId = '123e4567-e89b-12d3-a456-426614174002'

  it('should accept partial updates', () => {
    const result = scheduleUpdateSchema.parse({
      id: scheduleId,
      name: 'Updated name',
    })

    expect(result.id).toBe(scheduleId)
    expect(result.name).toBe('Updated name')
    expect(result.scheduleType).toBeUndefined()
  })

  it('should require scheduleType when updating scheduleValue', () => {
    expect(() =>
      scheduleUpdateSchema.parse({
        id: scheduleId,
        scheduleValue: '0 0 * * *',
      })
    ).toThrow(/scheduleType is required/)
  })

  it('should validate scheduleValue with scheduleType', () => {
    const result = scheduleUpdateSchema.parse({
      id: scheduleId,
      scheduleType: 'cron',
      scheduleValue: '0 0 * * *',
    })

    expect(result.scheduleType).toBe('cron')
    expect(result.scheduleValue).toBe('0 0 * * *')
  })

  it('should reject invalid cron when updating', () => {
    expect(() =>
      scheduleUpdateSchema.parse({
        id: scheduleId,
        scheduleType: 'cron',
        scheduleValue: 'invalid',
      })
    ).toThrow(/Invalid schedule value/)
  })

  it('should reject oversized and repeated-list cron expressions on update without invoking cron-parser (#13917)', () => {
    const parseSpy = jest.spyOn(CronExpressionParser, 'parse')
    try {
      const tenKbRepeatedList = `${'*,'.repeat(5000)}* * * * *`
      const sixtyOneItems = `${'*,'.repeat(MAX_CRON_FIELD_LIST_ITEMS)}* * * * *`

      for (const scheduleValue of [tenKbRepeatedList, sixtyOneItems]) {
        const result = scheduleUpdateSchema.safeParse({
          id: scheduleId,
          scheduleType: 'cron',
          scheduleValue,
        })
        expect(result.success).toBe(false)
        if (!result.success) {
          expect(result.error.issues.some((issue) => issue.path.includes('scheduleValue'))).toBe(true)
        }
      }

      expect(parseSpy).not.toHaveBeenCalled()
    } finally {
      parseSpy.mockRestore()
    }
  })

  it('should reject invalid interval when updating', () => {
    expect(() =>
      scheduleUpdateSchema.parse({
        id: scheduleId,
        scheduleType: 'interval',
        scheduleValue: '15x',
      })
    ).toThrow(/Invalid schedule value/)
  })

  it('should reject interval values below one minute when updating', () => {
    expect(() =>
      scheduleUpdateSchema.parse({
        id: scheduleId,
        scheduleType: 'interval',
        scheduleValue: '1s',
      })
    ).toThrow(/Invalid schedule value/)
  })

  it('should require targetQueue when changing to queue target', () => {
    expect(() =>
      scheduleUpdateSchema.parse({
        id: scheduleId,
        targetType: 'queue',
      })
    ).toThrow(/corresponding targetQueue/)
  })

  it('should require targetCommand when changing to command target', () => {
    expect(() =>
      scheduleUpdateSchema.parse({
        id: scheduleId,
        targetType: 'command',
      })
    ).toThrow(/corresponding targetQueue or targetCommand/)
  })

  it('should accept valid command update', () => {
    const result = scheduleUpdateSchema.parse({
      id: scheduleId,
      targetType: 'command',
      targetCommand: 'test.command.schedulable',
    })

    expect(result.targetType).toBe('command')
    expect(result.targetCommand).toBe('test.command.schedulable')
  })

  it('should reject non-existent command on update', () => {
    expect(() =>
      scheduleUpdateSchema.parse({
        id: scheduleId,
        targetCommand: 'does.not.exist',
      })
    ).toThrow(/Command does not exist/)
  })

  it('should allow enabling/disabling schedule', () => {
    const result1 = scheduleUpdateSchema.parse({
      id: scheduleId,
      isEnabled: false,
    })

    const result2 = scheduleUpdateSchema.parse({
      id: scheduleId,
      isEnabled: true,
    })

    expect(result1.isEnabled).toBe(false)
    expect(result2.isEnabled).toBe(true)
  })

  it('should allow updating targetPayload', () => {
    const result = scheduleUpdateSchema.parse({
      id: scheduleId,
      targetPayload: { key: 'value', nested: { foo: 'bar' } },
    })

    expect(result.targetPayload).toEqual({ key: 'value', nested: { foo: 'bar' } })
  })

  it('should allow clearing targetPayload with null', () => {
    const result = scheduleUpdateSchema.parse({
      id: scheduleId,
      targetPayload: null,
    })

    expect(result.targetPayload).toBeNull()
  })

  it('should strip scope fields so scope stays immutable after creation', () => {
    const result = scheduleUpdateSchema.parse({
      id: scheduleId,
      name: 'Updated name',
      scopeType: 'organization',
      organizationId,
      tenantId,
    })

    // Scope is derived from the creator's auth context at create time and must
    // not be mutable via update. The edit form locks the Scope field to mirror
    // this contract (see scheduledJobFormConfig lockScope).
    expect((result as Record<string, unknown>).scopeType).toBeUndefined()
    expect((result as Record<string, unknown>).organizationId).toBeUndefined()
    expect((result as Record<string, unknown>).tenantId).toBeUndefined()
  })
})

describe('scheduleDeleteSchema', () => {
  it('should accept valid UUID', () => {
    const id = '123e4567-e89b-12d3-a456-426614174000'
    const result = scheduleDeleteSchema.parse({ id })

    expect(result.id).toBe(id)
  })

  it('should reject invalid UUID', () => {
    expect(() =>
      scheduleDeleteSchema.parse({ id: 'not-a-uuid' })
    ).toThrow()
  })

  it('should reject missing id', () => {
    expect(() =>
      scheduleDeleteSchema.parse({})
    ).toThrow()
  })
})

describe('scheduleListQuerySchema', () => {
  it('should apply default values', () => {
    const result = scheduleListQuerySchema.parse({})

    expect(result.page).toBe(1)
    expect(result.pageSize).toBe(20)
  })

  it('should parse pagination parameters', () => {
    const result = scheduleListQuerySchema.parse({
      page: '3',
      pageSize: '50',
    })

    expect(result.page).toBe(3)
    expect(result.pageSize).toBe(50)
  })

  it('should reject page less than 1', () => {
    expect(() =>
      scheduleListQuerySchema.parse({ page: '0' })
    ).toThrow()
  })

  it('should reject pageSize greater than 100', () => {
    expect(() =>
      scheduleListQuerySchema.parse({ pageSize: '101' })
    ).toThrow()
  })

  it('should parse filter parameters', () => {
    const result = scheduleListQuerySchema.parse({
      scopeType: 'tenant',
      isEnabled: 'true',
      sourceType: 'module',
      sourceModule: 'catalog',
      search: 'backup',
    })

    expect(result.scopeType).toBe('tenant')
    expect(result.isEnabled).toBe(true)
    expect(result.sourceType).toBe('module')
    expect(result.sourceModule).toBe('catalog')
    expect(result.search).toBe('backup')
  })

  it('should parse sort parameters', () => {
    const result = scheduleListQuerySchema.parse({
      sort: 'name',
      order: 'desc',
    })

    expect(result.sort).toBe('name')
    expect(result.order).toBe('desc')
  })

  it('should accept string values for isEnabled and parse as booleans', () => {
    const result1 = scheduleListQuerySchema.parse({ isEnabled: 'true' })
    const result2 = scheduleListQuerySchema.parse({ isEnabled: 'false' })

    expect(result1.isEnabled).toBe(true)
    expect(result2.isEnabled).toBe(false)
  })
})

describe('scheduleTriggerSchema', () => {
  it('should accept valid schedule id', () => {
    const id = '123e4567-e89b-12d3-a456-426614174000'
    const result = scheduleTriggerSchema.parse({ id })

    expect(result.id).toBe(id)
  })

  it('should strip unknown fields (userId is no longer accepted)', () => {
    const id = '123e4567-e89b-12d3-a456-426614174000'
    const result = scheduleTriggerSchema.parse({ id })

    expect(result.id).toBe(id)
    expect((result as Record<string, unknown>).userId).toBeUndefined()
  })

  it('should reject invalid UUID for id', () => {
    expect(() =>
      scheduleTriggerSchema.parse({ id: 'not-a-uuid' })
    ).toThrow()
  })
})

describe('scheduleRunsQuerySchema', () => {
  it('should apply default values', () => {
    const result = scheduleRunsQuerySchema.parse({})

    expect(result.page).toBe(1)
    expect(result.pageSize).toBe(20)
  })

  it('should parse filter parameters', () => {
    const scheduleId = '123e4567-e89b-12d3-a456-426614174000'
    const result = scheduleRunsQuerySchema.parse({
      scheduledJobId: scheduleId,
      status: 'completed',
      triggerType: 'manual',
      fromDate: '2025-01-01T00:00:00.000Z',
      toDate: '2025-12-31T23:59:59.999Z',
    })

    expect(result.scheduledJobId).toBe(scheduleId)
    expect(result.status).toBe('completed')
    expect(result.triggerType).toBe('manual')
    expect(result.fromDate).toBe('2025-01-01T00:00:00.000Z')
    expect(result.toDate).toBe('2025-12-31T23:59:59.999Z')
  })

  it('should accept all valid status values', () => {
    const statuses = ['running', 'completed', 'failed', 'skipped'] as const

    statuses.forEach(status => {
      const result = scheduleRunsQuerySchema.parse({ status })
      expect(result.status).toBe(status)
    })
  })

  it('should reject invalid status', () => {
    expect(() =>
      scheduleRunsQuerySchema.parse({ status: 'invalid' })
    ).toThrow()
  })

  it('should accept all valid trigger types', () => {
    const types = ['scheduled', 'manual'] as const

    types.forEach(triggerType => {
      const result = scheduleRunsQuerySchema.parse({ triggerType })
      expect(result.triggerType).toBe(triggerType)
    })
  })

  it('should reject invalid datetime format', () => {
    expect(() =>
      scheduleRunsQuerySchema.parse({ fromDate: 'not-a-date' })
    ).toThrow()
  })

  it('should parse sort parameters', () => {
    const result = scheduleRunsQuerySchema.parse({
      sort: 'startedAt',
      order: 'asc',
    })

    expect(result.sort).toBe('startedAt')
    expect(result.order).toBe('asc')
  })
})

describe('schedule id format', () => {
  const hex = createHash('sha256').update('payment_gateways:session-initialization-prune').digest('hex')
  const moduleScheduleId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
  const nonRfcScheduleId = 'a1b2c3d4-e5f6-a7b8-c9d0-e1f2a3b4c5d6'

  it.each([moduleScheduleId, nonRfcScheduleId])(
    'accepts a UUID-formatted id without RFC 4122 version/variant bits (%s)',
    (id) => {
      expect(scheduleTriggerSchema.parse({ id }).id).toBe(id)
      expect(scheduleDeleteSchema.parse({ id }).id).toBe(id)
      expect(scheduleUpdateSchema.parse({ id, name: 'Renamed' }).id).toBe(id)
      expect(scheduleListQuerySchema.parse({ id }).id).toBe(id)
      expect(scheduleRunsQuerySchema.parse({ scheduledJobId: id }).scheduledJobId).toBe(id)
    }
  )

  it.each(['not-a-uuid', 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6', 'g1b2c3d4-e5f6-a7b8-c9d0-e1f2a3b4c5d6'])(
    'rejects a non-UUID string (%s)',
    (id) => {
      expect(scheduleTriggerSchema.safeParse({ id }).success).toBe(false)
      expect(scheduleDeleteSchema.safeParse({ id }).success).toBe(false)
      expect(scheduleUpdateSchema.safeParse({ id }).success).toBe(false)
      expect(scheduleListQuerySchema.safeParse({ id }).success).toBe(false)
      expect(scheduleRunsQuerySchema.safeParse({ scheduledJobId: id }).success).toBe(false)
    }
  )
})

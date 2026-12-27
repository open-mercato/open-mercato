import { createHash } from 'node:crypto'
import { RETENTION_PRUNE_QUEUE } from '../prune'
import { isGuidShape, isUuid } from '../../crud/ids'
import {
  buildRetentionScheduleRegistration,
  DEFAULT_RETENTION_SCHEDULE_CRON,
  DEFAULT_RETENTION_SCHEDULE_TIMEZONE,
  registerDeclaredRetentionSchedules,
  registerModuleRetentionSchedules,
  registerRetentionSchedule,
  stableScheduleUuid,
  stableScheduleUuidV5,
  type RetentionScheduleContainer,
  type RetentionScheduleRegistration,
} from '../schedule'

describe('retention schedule helpers', () => {
  describe('stableScheduleUuid', () => {
    it('hashes keys deterministically with SHA-256 into 8-4-4-4-12 UUID format', () => {
      const key = 'auth:retention-prune'
      const hex = createHash('sha256').update(key).digest('hex')
      const expected = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`

      expect(stableScheduleUuid(key)).toBe(expected)
      expect(stableScheduleUuid(key)).toBe(stableScheduleUuid(key))
      expect(stableScheduleUuid('auth:retention-prune')).not.toBe(stableScheduleUuid('messages:retention-prune'))
    })

    it('rejects empty keys', () => {
      expect(() => stableScheduleUuid('')).toThrow('[internal]')
      expect(() => stableScheduleUuid('   ')).toThrow('[internal]')
    })

    it('matches the legacy unversioned SHA-256 output byte-for-byte for every migrated caller key', () => {
      const legacyUnversioned = (stableKey: string): string => {
        const hex = createHash('sha256').update(stableKey).digest('hex')
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
      }
      const tenantId = '11111111-2222-4333-8444-555555555555'
      const orgId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
      const callerKeys = [
        `example:todos-bulk-dispatch:${tenantId}:${orgId}`,
        'ai_assistant:pending-action-cleanup',
        'ai_assistant:token-usage-prune',
        'ai_assistant:agent-run-prune',
        `cart:mark-abandoned:${tenantId}`,
        `cart:expire:${tenantId}`,
        `cart:release-stale-locks:${tenantId}`,
        `cart:purge-expired:${tenantId}`,
        `communication_channels:poll-tick:${orgId}`,
        `communication_channels:gmail-renew-watch:${orgId}`,
        `communication_channels:push-renew-watch:${orgId}`,
        `calendar_sync:poll-tick:${orgId}`,
        `calendar_sync:horizon-roll:${orgId}`,
        `calendar_sync:status-cleanup:${orgId}`,
        `payment_gateways:session-initialization-prune:${tenantId}:${orgId}`,
        `push_notifications:reclaim-stuck:${tenantId}`,
        `translations:reindex-outbox:${tenantId}`,
        `warranty_claims:sla-sweep:${orgId}`,
        `workflows:definition-metric-rollup:${orgId}`,
        `customer_groups:expire-approvals:${tenantId}`,
        `agent_orchestrator:trace-content-retention:${orgId}`,
        `agent_orchestrator:metric-rollup:${orgId}`,
        'agent_orchestrator:pricing-sync',
        `promotions:code-reservation-sweep:${tenantId}`,
      ]

      for (const key of callerKeys) {
        const actual = stableScheduleUuid(key)
        expect(actual).toBe(legacyUnversioned(key))
        expect(isGuidShape(actual)).toBe(true)
      }
    })
  })

  describe('stableScheduleUuidV5', () => {
    it('matches both legacy checkout byte and gateway-tpay hex v5 formulas byte-for-byte', () => {
      const legacyCheckoutV5 = (input: string): string => {
        const bytes = createHash('sha256').update(input).digest().subarray(0, 16)
        bytes[6] = (bytes[6] & 0x0f) | 0x50
        bytes[8] = (bytes[8] & 0x3f) | 0x80
        const hex = Buffer.from(bytes).toString('hex')
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
      }
      const legacyTpayV5 = (stableKey: string): string => {
        const hex = createHash('sha256').update(stableKey).digest('hex')
        const version = `5${hex.slice(13, 16)}`
        const variant = `${((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}`
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${version}-${variant}-${hex.slice(20, 32)}`
      }

      const tenantId = '11111111-2222-4333-8444-555555555555'
      const orgId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
      const v5Keys = [
        `checkout:expire-checkout-sessions:${tenantId}:${orgId}`,
        `checkout:transaction-expiry:${tenantId}:${orgId}`,
        `gateway_tpay:status-poller:${tenantId}:${orgId}`,
      ]

      for (const key of v5Keys) {
        const actual = stableScheduleUuidV5(key)
        expect(actual).toBe(legacyCheckoutV5(key))
        expect(actual).toBe(legacyTpayV5(key))
        expect(actual[14]).toBe('5')
        expect(['8', '9', 'a', 'b']).toContain(actual[19])
        expect(isUuid(actual)).toBe(true)
        expect(isGuidShape(actual)).toBe(true)
      }
    })

    it('rejects empty keys', () => {
      expect(() => stableScheduleUuidV5('')).toThrow('[internal]')
      expect(() => stableScheduleUuidV5('   ')).toThrow('[internal]')
    })
  })

  describe('buildRetentionScheduleRegistration', () => {
    it('builds a system UTC cron registration on the shared retention-prune queue and omits isEnabled', () => {
      const registration = buildRetentionScheduleRegistration({
        moduleId: 'webhooks',
        key: 'webhooks:retention-prune',
      })

      expect(registration).toEqual({
        id: stableScheduleUuid('webhooks:retention-prune'),
        name: 'webhooks operational retention prune',
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: DEFAULT_RETENTION_SCHEDULE_CRON,
        timezone: DEFAULT_RETENTION_SCHEDULE_TIMEZONE,
        targetType: 'queue',
        targetQueue: RETENTION_PRUNE_QUEUE,
        targetPayload: { module: 'webhooks' },
        sourceType: 'module',
        sourceModule: 'webhooks',
      })
      expect(registration.scheduleValue).toBe('0 3 * * *')
      expect(registration.timezone).toBe('UTC')
      expect('isEnabled' in registration).toBe(false)
    })

    it('uses an empty targetPayload {} by default for existing dedicated queues', () => {
      const sessions = buildRetentionScheduleRegistration({
        moduleId: 'customer_accounts',
        queue: 'customer-accounts-cleanup-sessions',
        key: 'customer_accounts:cleanup-sessions',
        name: 'Customer portal expired sessions cleanup',
        description: 'Prunes expired and revoked customer_user_sessions rows.',
      })

      expect(sessions).toEqual({
        id: stableScheduleUuid('customer_accounts:cleanup-sessions'),
        name: 'Customer portal expired sessions cleanup',
        description: 'Prunes expired and revoked customer_user_sessions rows.',
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: '0 3 * * *',
        timezone: 'UTC',
        targetType: 'queue',
        targetQueue: 'customer-accounts-cleanup-sessions',
        targetPayload: {},
        sourceType: 'module',
        sourceModule: 'customer_accounts',
      })
      expect('isEnabled' in sessions).toBe(false)
    })

    it('defaults the schedule key when omitted', () => {
      const shared = buildRetentionScheduleRegistration({ moduleId: 'auth' })
      expect(shared.id).toBe(stableScheduleUuid('auth:retention-prune'))

      const dedicated = buildRetentionScheduleRegistration({
        moduleId: 'integrations',
        queue: 'integration-log-pruner',
      })
      expect(dedicated.id).toBe(stableScheduleUuid('integrations:integration-log-pruner'))
      expect(dedicated.targetPayload).toEqual({})
    })
  })

  describe('registerRetentionSchedule', () => {
    it('does not resolve schedulerService when it is not registered in the container', async () => {
      const resolve = jest.fn()
      const container: RetentionScheduleContainer = {
        hasRegistration: () => false,
        resolve,
      }

      const result = await registerRetentionSchedule(container, {
        moduleId: 'auth',
        key: 'auth:retention-prune',
      })

      expect(result).toEqual({
        registered: false,
        scheduleId: stableScheduleUuid('auth:retention-prune'),
        key: 'auth:retention-prune',
        queue: 'retention-prune',
        reason: 'scheduler_unavailable',
      })
      expect(resolve).not.toHaveBeenCalled()

      const missingContainerResult = await registerRetentionSchedule(undefined, {
        moduleId: 'auth',
        key: 'auth:retention-prune',
      })
      expect(missingContainerResult.registered).toBe(false)
      expect(missingContainerResult.reason).toBe('scheduler_unavailable')
    })

    it('registers with schedulerService and forwards upgrade-action transaction options when supplied', async () => {
      const register = jest.fn().mockResolvedValue(undefined)
      const container: RetentionScheduleContainer = {
        hasRegistration: (name) => name === 'schedulerService',
        resolve: jest.fn(() => ({ register })),
      }

      const first = await registerRetentionSchedule(container, {
        moduleId: 'integrations',
        queue: 'integration-log-pruner',
        key: 'integrations:log-pruner',
      })

      expect(first).toEqual({
        registered: true,
        scheduleId: stableScheduleUuid('integrations:log-pruner'),
        key: 'integrations:log-pruner',
        queue: 'integration-log-pruner',
      })
      expect(register).toHaveBeenCalledTimes(1)
      expect(register.mock.calls[0]).toHaveLength(1)
      expect(register.mock.calls[0][0]).toMatchObject({
        id: stableScheduleUuid('integrations:log-pruner'),
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: '0 3 * * *',
        timezone: 'UTC',
        targetType: 'queue',
        targetQueue: 'integration-log-pruner',
        targetPayload: {},
        sourceType: 'module',
        sourceModule: 'integrations',
      })
      expect('isEnabled' in register.mock.calls[0][0]).toBe(false)

      const em = { marker: 'upgrade-transaction' } as never
      const afterCommit = jest.fn()
      await registerRetentionSchedule(
        container,
        { moduleId: 'forms', queue: 'forms-retention-purge', key: 'forms:retention-purge' },
        { em, afterCommit },
      )

      expect(register).toHaveBeenCalledTimes(2)
      expect(register.mock.calls[1]).toHaveLength(2)
      expect(register.mock.calls[1][1]).toEqual({ em, afterCommit })
    })

    it('preserves an administrator disabled toggle across repeated registrations', async () => {
      const rows = new Map<string, RetentionScheduleRegistration & { isEnabled: boolean }>()
      const schedulerService = {
        register: jest.fn(async (registration: RetentionScheduleRegistration & { isEnabled?: boolean }) => {
          const existing = rows.get(registration.id)
          const nextIsEnabled = registration.isEnabled !== undefined
            ? registration.isEnabled
            : (existing?.isEnabled ?? true)
          rows.set(registration.id, { ...registration, isEnabled: nextIsEnabled })
        }),
      }
      const container: RetentionScheduleContainer = {
        hasRegistration: (name) => name === 'schedulerService',
        resolve: () => schedulerService,
      }

      const first = await registerRetentionSchedule(container, {
        moduleId: 'notifications',
        key: 'notifications:retention-prune',
      })
      expect(rows.get(first.scheduleId)?.isEnabled).toBe(true)

      // Administrator disables the retention schedule in the scheduler UI.
      rows.get(first.scheduleId)!.isEnabled = false

      // Re-running seedDefaults for a new tenant or an upgrade action must keep it disabled.
      await registerRetentionSchedule(container, {
        moduleId: 'notifications',
        key: 'notifications:retention-prune',
      })
      expect(rows.get(first.scheduleId)?.isEnabled).toBe(false)
      expect(rows.get(first.scheduleId)?.scheduleType).toBe('cron')
      expect(rows.get(first.scheduleId)?.scheduleValue).toBe('0 3 * * *')
    })
  })
})

describe('declared retention schedules', () => {
  const declaration = {
    dataClasses: [],
    operationalRetention: [{
      key: 'example:cleanup',
      name: 'Example cleanup',
      queue: 'example-cleanup',
      cron: '0 4 * * *',
      timezone: 'Europe/Warsaw',
      targetPayload: { batchSize: 20 },
      tables: ['example_items'],
    }],
  }

  it('passes overrides and the transaction options to the scheduler', async () => {
    const register = jest.fn()
    const container = {
      hasRegistration: () => true,
      resolve: jest.fn(() => ({ register })) as RetentionScheduleContainer['resolve'],
    }
    const tx = { afterCommit: jest.fn() }

    const [result] = await registerModuleRetentionSchedules(container, 'example', declaration, tx)

    expect(result.registered).toBe(true)
    expect(register).toHaveBeenCalledWith({
      id: stableScheduleUuid('example:cleanup'),
      name: 'Example cleanup',
      scopeType: 'system',
      scheduleType: 'cron',
      scheduleValue: '0 4 * * *',
      timezone: 'Europe/Warsaw',
      targetType: 'queue',
      targetQueue: 'example-cleanup',
      targetPayload: { batchSize: 20 },
      sourceType: 'module',
      sourceModule: 'example',
    }, tx)
    expect(register.mock.calls[0][1]).toBe(tx)
  })

  it('skips disabled modules before inspecting declarations and reports an unavailable scheduler', async () => {
    const summary = await registerDeclaredRetentionSchedules(null, {
      modules: [
        { id: 'example', privacy: declaration },
        {
          id: 'disabled',
          get privacy(): never {
            throw new Error('[internal] Disabled declaration should not be read')
          },
        },
      ],
      enabledModuleIds: new Set(['example']),
    })

    expect(summary).toEqual({
      registered: [],
      skippedModules: ['disabled'],
      unavailable: [{
        registered: false,
        reason: 'scheduler_unavailable',
        key: 'example:cleanup',
        queue: 'example-cleanup',
        scheduleId: stableScheduleUuid('example:cleanup'),
      }],
    })
  })
})

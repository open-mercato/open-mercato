const enqueue = jest.fn(async () => 'job-id')

jest.mock('@open-mercato/queue', () => ({
  createModuleQueue: jest.fn(() => ({ enqueue })),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => null,
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import {
  buildClaimPurgeSlotStatement,
  maybeEnqueueQuoteViewPurge,
  purgeOrganizationQuoteViews,
  registerQuoteViewRetentionSchedule,
  runQuoteViewRetentionJob,
  sweepDeletedPortalUsers,
  QUOTE_VIEW_RETENTION_QUEUE,
  QUOTE_VIEW_RETENTION_SCHEDULE_ID,
} from '../quoteViewRetention'
import { createCapturingKysely, type CapturedQuery } from './helpers/capturingKysely'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SCOPE = { tenantId: TENANT_ID, organizationId: ORG_ID }
const USER_A = '77777777-7777-4777-8777-777777777777'
const USER_B = '88888888-8888-4888-8888-888888888888'

type Registry = Record<string, unknown>

function containerWith(registry: Registry) {
  return {
    resolve: (name: string) => {
      if (name in registry) return registry[name]
      const error = new Error(`Could not resolve '${name}'.\n\nResolution path: ${name}`)
      error.name = 'AwilixResolutionError'
      throw error
    },
  }
}

function asEm(em: { getKysely: unknown }): EntityManager {
  return em as unknown as EntityManager
}

beforeEach(() => {
  enqueue.mockClear()
})

describe('purge slot', () => {
  test('claims the 24 h slot by writing last_purged_at only, never updated_at', () => {
    const { db } = createCapturingKysely()
    const compiled = buildClaimPurgeSlotStatement(SCOPE).compile(db)
    const text = compiled.sql.replace(/\s+/g, ' ')
    expect(text).toContain('set last_purged_at = now()')
    expect(text).not.toContain('updated_at')
    expect(text).toContain('hours => 24')
  })

  test('enqueues a purge only when the slot was claimed', async () => {
    const claimed = createCapturingKysely(() => [{ id: 'settings-id' }])
    await maybeEnqueueQuoteViewPurge(asEm(claimed.em), SCOPE)
    expect(enqueue).toHaveBeenCalledWith(SCOPE, undefined)

    enqueue.mockClear()
    const notClaimed = createCapturingKysely(() => [])
    await maybeEnqueueQuoteViewPurge(asEm(notClaimed.em), SCOPE)
    expect(enqueue).not.toHaveBeenCalled()
  })

  test('a failing enqueue never fails the caller', async () => {
    enqueue.mockRejectedValueOnce(new Error('queue down'))
    const claimed = createCapturingKysely(() => [{ id: 'settings-id' }])
    await expect(maybeEnqueueQuoteViewPurge(asEm(claimed.em), SCOPE)).resolves.toBeUndefined()
  })
})

describe('retention schedule', () => {
  test('registers an idempotent system schedule on the retention queue', async () => {
    const register = jest.fn(async () => undefined)
    await expect(registerQuoteViewRetentionSchedule(containerWith({ schedulerService: { register } }))).resolves.toBe(true)
    expect(register).toHaveBeenCalledWith(
      expect.objectContaining({
        id: QUOTE_VIEW_RETENTION_SCHEDULE_ID,
        scopeType: 'system',
        scheduleType: 'cron',
        targetType: 'queue',
        targetQueue: QUOTE_VIEW_RETENTION_QUEUE,
        sourceModule: 'sales',
      }),
    )
    expect(register.mock.calls[0][0]).not.toHaveProperty('isEnabled')
    expect(QUOTE_VIEW_RETENTION_SCHEDULE_ID).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })

  test('is a no-op without the scheduler module', async () => {
    await expect(registerQuoteViewRetentionSchedule(containerWith({}))).resolves.toBe(false)
  })
})

function retentionResponder(counts: { expired: number[]; orphanVisits: number[]; orphanObjections: number[] }) {
  const queues = { expired: [...counts.expired], orphanVisits: [...counts.orphanVisits], orphanObjections: [...counts.orphanObjections] }
  return (query: CapturedQuery) => {
    if (query.sql.startsWith('select retention_days')) return [{ retention_days: 90 }]
    if (query.sql.includes('make_interval(days => $')) return [{ count: queues.expired.shift() ?? 0 }]
    if (query.sql.includes('from sales_quote_views as v') && query.sql.includes('not exists')) {
      return [{ count: queues.orphanVisits.shift() ?? 0 }]
    }
    if (query.sql.includes('from sales_quote_view_objections as o') && query.sql.includes('not exists')) {
      return [{ count: queues.orphanObjections.shift() ?? 0 }]
    }
    return []
  }
}

describe('organization purge', () => {
  test('drains full batches and stops at the first partial one', async () => {
    const { em, queries } = createCapturingKysely(retentionResponder({ expired: [2, 2, 1], orphanVisits: [0], orphanObjections: [1] }))
    const result = await purgeOrganizationQuoteViews(asEm(em), containerWith({}), SCOPE, { batchSize: 2, maxBatches: 5 })
    expect(result).toMatchObject({ expiredVisits: 5, orphanVisits: 0, orphanObjections: 1, needsContinuation: false })
    expect(result.portalSweep.status).toBe('skipped')
    const expiredBatches = queries.filter((query) => query.sql.includes('make_interval(days => $'))
    expect(expiredBatches).toHaveLength(3)
    expect(expiredBatches[0].parameters).toEqual(expect.arrayContaining([TENANT_ID, ORG_ID, 90, 2]))
    expect(expiredBatches[0].sql).toContain('for update skip locked')
  })

  test('asks for a continuation when the batch budget runs out', async () => {
    const { em } = createCapturingKysely(retentionResponder({ expired: [2, 2, 2], orphanVisits: [0], orphanObjections: [0] }))
    const result = await purgeOrganizationQuoteViews(asEm(em), containerWith({}), SCOPE, { batchSize: 2, maxBatches: 2 })
    expect(result.needsContinuation).toBe(true)
  })

  test('a job without scope fans out one purge per organization', async () => {
    const { em } = createCapturingKysely((query) =>
      query.sql.startsWith('select tenant_id, organization_id')
        ? [
            { tenant_id: TENANT_ID, organization_id: ORG_ID },
            { tenant_id: TENANT_ID, organization_id: USER_A },
          ]
        : [],
    )
    await runQuoteViewRetentionJob({ tenantId: null, organizationId: null }, { em: asEm(em), container: containerWith({}) })
    expect(enqueue).toHaveBeenCalledTimes(2)
    expect(enqueue).toHaveBeenCalledWith({ tenantId: TENANT_ID, organizationId: USER_A }, undefined)
  })
})

describe('portal-user sweep', () => {
  function sweepDb() {
    return createCapturingKysely((query) => {
      if (query.sql.startsWith('select candidates.customer_user_id')) {
        return [{ customer_user_id: USER_A }, { customer_user_id: USER_B }]
      }
      if (query.sql.startsWith('with deleted_visits')) return [{ deleted_visits: 3, deleted_objections: 1 }]
      return []
    })
  }

  test('deletes rows only of users the service reports as missing (strict null)', async () => {
    const { em, queries } = sweepDb()
    const findById = jest.fn(async (id: string) => (id === USER_A ? null : undefined))
    const result = await sweepDeletedPortalUsers(asEm(em), containerWith({ customerUserService: { findById } }), SCOPE)
    expect(result).toEqual({ status: 'completed', checked: 2, missingUsers: 1, deletedVisits: 3, deletedObjections: 1 })
    expect(findById).toHaveBeenCalledWith(USER_A, TENANT_ID)
    const deleteQuery = queries.find((query) => query.sql.startsWith('with deleted_visits'))
    expect(deleteQuery?.parameters).toEqual(expect.arrayContaining([[USER_A]]))
    expect(queries[0].sql).toContain('order by random() limit $')
    expect(queries[0].parameters).toEqual(expect.arrayContaining([200]))
  })

  test('aborts without deleting anything when a lookup throws', async () => {
    const { em, queries } = sweepDb()
    const findById = jest.fn(async (id: string) => {
      if (id === USER_B) throw new Error('service down')
      return null
    })
    const result = await sweepDeletedPortalUsers(asEm(em), containerWith({ customerUserService: { findById } }), SCOPE)
    expect(result.status).toBe('aborted')
    expect(queries.some((query) => query.sql.startsWith('with deleted_visits'))).toBe(false)
  })

  test('is skipped when customer_accounts is disabled', async () => {
    const { em, queries } = sweepDb()
    const result = await sweepDeletedPortalUsers(asEm(em), containerWith({}), SCOPE)
    expect(result.status).toBe('skipped')
    expect(queries).toHaveLength(0)
  })
})

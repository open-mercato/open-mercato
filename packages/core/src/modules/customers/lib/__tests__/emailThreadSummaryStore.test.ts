import type { EntityManager } from '@mikro-orm/postgresql'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/auth/lib/emailHash', () => ({
  emailHashLookupValues: (email: string) => [`keyed:${email}`, `legacy:${email}`],
}))

const mockLoggerInstance = {
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  child: jest.fn(),
}
mockLoggerInstance.child.mockImplementation(() => mockLoggerInstance)

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: jest.fn(() => mockLoggerInstance),
}))

const mockReportError = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import {
  bumpEpochAndPurgeEmailThreadSummaries,
  cleanupEmailThreadSummariesForEntity,
  countEmailThreadSummaries,
  deleteEmailThreadSummariesForEntity,
  emitEmailThreadSummaryIndexPurge,
  lockSummaryEpoch,
  readSummaryEpoch,
  resolveStaffUserIdsByEmail,
  type EmailThreadSummaryEventBus,
} from '../emailThreadSummaryStore'
import { createFakeDatabase } from './emailThreadSummaryKysely'

const mockFindWithDecryption = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>

const tenantId = '00000000-0000-4000-8000-000000000001'
const organizationId = '00000000-0000-4000-8000-000000000002'
const otherOrganizationId = '00000000-0000-4000-8000-000000000003'
const entityId = '00000000-0000-4000-8000-000000000020'
const SUMMARY_ENTITY_TYPE = 'customers:customer_email_thread_summary'

function buildEventBus() {
  const emitEvent = jest.fn(async () => undefined)
  const eventBus: EmailThreadSummaryEventBus = { emitEvent }
  return { eventBus, emitEvent }
}

beforeEach(() => {
  mockFindWithDecryption.mockReset()
  mockLoggerInstance.warn.mockClear()
})

describe('readSummaryEpoch', () => {
  it('returns the epoch of the tenant row', async () => {
    const { em, queries } = createFakeDatabase(() => ({ rows: [{ epoch: 7 }] }))
    await expect(readSummaryEpoch(em, tenantId)).resolves.toBe(7)
    expect(queries).toHaveLength(1)
    expect(queries[0].sql).toBe(
      'select "epoch" from "customer_email_thread_summary_epochs" where "tenant_id" = $1',
    )
    expect(queries[0].parameters).toEqual([tenantId])
  })

  it('returns 0 when the tenant has no epoch row yet', async () => {
    const { em } = createFakeDatabase()
    await expect(readSummaryEpoch(em, tenantId)).resolves.toBe(0)
  })
})

describe('lockSummaryEpoch', () => {
  it('creates the tenant row when missing, then reads the epoch under a share lock', async () => {
    const { em, queries } = createFakeDatabase((query) =>
      query.sql.startsWith('select') ? { rows: [{ epoch: 3 }] } : { numAffectedRows: BigInt(0) },
    )

    await expect(lockSummaryEpoch(em, tenantId)).resolves.toBe(3)

    expect(queries).toHaveLength(2)
    expect(queries[0].sql).toContain('insert into "customer_email_thread_summary_epochs"')
    expect(queries[0].sql).toContain('on conflict ("tenant_id") do nothing')
    expect(queries[0].parameters.slice(0, 2)).toEqual([tenantId, 0])
    expect(queries[1].sql).toBe(
      'select "epoch" from "customer_email_thread_summary_epochs" where "tenant_id" = $1 for share',
    )
    expect(queries[1].parameters).toEqual([tenantId])
  })

  it('fails instead of reporting epoch 0 when the row cannot be read back', async () => {
    const { em } = createFakeDatabase()
    await expect(lockSummaryEpoch(em, tenantId)).rejects.toThrow()
  })
})

describe('countEmailThreadSummaries', () => {
  it('counts the rows of one organization', async () => {
    const { em, queries } = createFakeDatabase(() => ({ rows: [{ total: '12' }] }))
    await expect(countEmailThreadSummaries(em, { tenantId, organizationId })).resolves.toBe(12)
    expect(queries[0].sql).toBe(
      'select count(*) as "total" from "customer_email_thread_summaries" where "tenant_id" = $1 and "organization_id" = $2',
    )
    expect(queries[0].parameters).toEqual([tenantId, organizationId])
  })

  it('counts the whole tenant when the scope has no organization', async () => {
    const { em, queries } = createFakeDatabase(() => ({ rows: [{ total: '4' }] }))
    await expect(countEmailThreadSummaries(em, { tenantId, organizationId: null })).resolves.toBe(4)
    expect(queries[0].sql).toBe(
      'select count(*) as "total" from "customer_email_thread_summaries" where "tenant_id" = $1',
    )
    expect(queries[0].parameters).toEqual([tenantId])
  })

  it('returns 0 when the count yields no row', async () => {
    const { em } = createFakeDatabase()
    await expect(countEmailThreadSummaries(em, { tenantId })).resolves.toBe(0)
  })
})

describe('bumpEpochAndPurgeEmailThreadSummaries', () => {
  function createTransactionalEm(deletedRows: number) {
    const inner = createFakeDatabase((query) =>
      query.sql.startsWith('delete') ? { numAffectedRows: BigInt(deletedRows) } : { numAffectedRows: BigInt(1) },
    )
    const outerGetKysely = jest.fn(() => {
      throw new Error('[internal] the purge must run on the transaction entity manager')
    })
    const transactional = jest.fn(async (callback: (transactionalEm: EntityManager) => Promise<number>) =>
      callback(inner.em),
    )
    const em = { getKysely: outerGetKysely, transactional } as unknown as EntityManager
    return { em, queries: inner.queries, transactional, outerGetKysely }
  }

  it('bumps the tenant epoch and deletes the organization rows in one transaction', async () => {
    const { em, queries, transactional, outerGetKysely } = createTransactionalEm(5)

    await expect(bumpEpochAndPurgeEmailThreadSummaries(em, { tenantId, organizationId })).resolves.toBe(5)

    expect(transactional).toHaveBeenCalledTimes(1)
    expect(outerGetKysely).not.toHaveBeenCalled()
    expect(queries).toHaveLength(2)
    expect(queries[0].sql).toContain('insert into "customer_email_thread_summary_epochs"')
    expect(queries[0].sql).toContain(
      'on conflict ("tenant_id") do update set "epoch" = "customer_email_thread_summary_epochs"."epoch" + ',
    )
    expect(queries[0].parameters.slice(0, 2)).toEqual([tenantId, 1])
    expect(queries[1].sql).toBe(
      'delete from "customer_email_thread_summaries" where "tenant_id" = $1 and "organization_id" = $2',
    )
    expect(queries[1].parameters).toEqual([tenantId, organizationId])
  })

  it('deletes every row of the tenant for a tenant-wide erasure', async () => {
    const { em, queries } = createTransactionalEm(9)

    await expect(bumpEpochAndPurgeEmailThreadSummaries(em, { tenantId, organizationId: null })).resolves.toBe(9)

    expect(queries[1].sql).toBe('delete from "customer_email_thread_summaries" where "tenant_id" = $1')
    expect(queries[1].parameters).toEqual([tenantId])
  })

  it('still bumps the epoch when the scope holds no summary', async () => {
    const { em, queries } = createTransactionalEm(0)
    await expect(bumpEpochAndPurgeEmailThreadSummaries(em, { tenantId })).resolves.toBe(0)
    expect(queries[0].sql).toContain('do update set "epoch"')
  })
})

describe('deleteEmailThreadSummariesForEntity', () => {
  it('deletes only the rows of that record in that tenant and organization', async () => {
    const { em, queries } = createFakeDatabase(() => ({ numAffectedRows: BigInt(2) }))

    await expect(
      deleteEmailThreadSummariesForEntity(em, { tenantId, organizationId, entityId }),
    ).resolves.toBe(2)

    expect(queries).toHaveLength(1)
    expect(queries[0].sql).toBe(
      'delete from "customer_email_thread_summaries" where "tenant_id" = $1 and "organization_id" = $2 and "entity_id" = $3',
    )
    expect(queries[0].parameters).toEqual([tenantId, organizationId, entityId])
  })

  it('returns 0 when nothing matched', async () => {
    const { em } = createFakeDatabase()
    await expect(
      deleteEmailThreadSummariesForEntity(em, { tenantId, organizationId, entityId }),
    ).resolves.toBe(0)
  })
})

describe('emitEmailThreadSummaryIndexPurge', () => {
  it('emits one persistent purge per organization that holds summary docs', async () => {
    const { em, queries } = createFakeDatabase(() => ({
      rows: [{ organization_id: organizationId }, { organization_id: otherOrganizationId }],
    }))
    const { eventBus, emitEvent } = buildEventBus()

    await expect(emitEmailThreadSummaryIndexPurge(em, eventBus, { tenantId, organizationId: null })).resolves.toBe(2)

    expect(queries).toHaveLength(1)
    expect(queries[0].sql).toBe(
      'select distinct "organization_id" from "entity_indexes" where "entity_type" = $1 and "tenant_id" = $2',
    )
    expect(queries[0].parameters).toEqual([SUMMARY_ENTITY_TYPE, tenantId])
    expect(emitEvent.mock.calls).toEqual([
      [
        'query_index.purge',
        { entityType: SUMMARY_ENTITY_TYPE, tenantId, organizationId },
        { persistent: true, tenantId, organizationId },
      ],
      [
        'query_index.purge',
        { entityType: SUMMARY_ENTITY_TYPE, tenantId, organizationId: otherOrganizationId },
        { persistent: true, tenantId, organizationId: otherOrganizationId },
      ],
    ])
  })

  it('restricts the lookup to the request organization when the scope has one', async () => {
    const { em, queries } = createFakeDatabase(() => ({ rows: [{ organization_id: organizationId }] }))
    const { eventBus, emitEvent } = buildEventBus()

    await expect(emitEmailThreadSummaryIndexPurge(em, eventBus, { tenantId, organizationId })).resolves.toBe(1)

    expect(queries[0].sql).toBe(
      'select distinct "organization_id" from "entity_indexes" where "entity_type" = $1 and "tenant_id" = $2 and "organization_id" = $3',
    )
    expect(queries[0].parameters).toEqual([SUMMARY_ENTITY_TYPE, tenantId, organizationId])
    expect(emitEvent).toHaveBeenCalledTimes(1)
    expect(emitEvent).toHaveBeenCalledWith(
      'query_index.purge',
      { entityType: SUMMARY_ENTITY_TYPE, tenantId, organizationId },
      { persistent: true, tenantId, organizationId },
    )
  })

  it('emits nothing when the index holds no summary doc', async () => {
    const { em, queries } = createFakeDatabase()
    const { eventBus, emitEvent } = buildEventBus()

    await expect(emitEmailThreadSummaryIndexPurge(em, eventBus, { tenantId, organizationId })).resolves.toBe(0)

    expect(queries).toHaveLength(1)
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('returns 0 without querying when there is no event bus', async () => {
    const { em, queries } = createFakeDatabase(() => ({ rows: [{ organization_id: organizationId }] }))

    await expect(emitEmailThreadSummaryIndexPurge(em, null, { tenantId, organizationId })).resolves.toBe(0)

    expect(em.getKysely).not.toHaveBeenCalled()
    expect(queries).toHaveLength(0)
  })

  it('does not throw when the event bus throws, and logs the shape only', async () => {
    const { em } = createFakeDatabase(() => ({ rows: [{ organization_id: organizationId }] }))
    const emitEvent = jest.fn(async () => {
      throw new TypeError('queue offline for alice@client.example')
    })

    await expect(
      emitEmailThreadSummaryIndexPurge(em, { emitEvent }, { tenantId, organizationId }),
    ).resolves.toBe(0)

    expect(mockLoggerInstance.warn).toHaveBeenCalledTimes(1)
    expect(mockLoggerInstance.warn.mock.calls[0][1]).toEqual({ errorName: 'TypeError', tenantId })
    expect(mockReportError).toHaveBeenCalledTimes(1)
    const [reported, context] = mockReportError.mock.calls[0] as [Error, Record<string, unknown>]
    expect(reported.message).toBe('[internal] email_thread_summary_index_purge_failed')
    expect(context).toEqual({
      module: 'customers',
      code: 'customers.email_thread_summary_index_purge_failed',
      attributes: { errorName: 'TypeError' },
    })
    expect(JSON.stringify([mockLoggerInstance.warn.mock.calls, context])).not.toContain('alice@client.example')
  })

  it('does not throw when the index table cannot be read', async () => {
    const { em } = createFakeDatabase(() => {
      throw new Error('relation "entity_indexes" does not exist')
    })
    const { eventBus, emitEvent } = buildEventBus()

    await expect(emitEmailThreadSummaryIndexPurge(em, eventBus, { tenantId })).resolves.toBe(0)

    expect(emitEvent).not.toHaveBeenCalled()
    expect(mockLoggerInstance.warn.mock.calls[0][1]).toEqual({ errorName: 'Error', tenantId })
  })
})

describe('resolveStaffUserIdsByEmail', () => {
  const scope = { tenantId, organizationId }
  const em = {} as EntityManager

  it('looks tenant users up by the email blind index and returns address → user id', async () => {
    mockFindWithDecryption.mockResolvedValue([
      { id: 'user-ada', emailHash: 'keyed:ada@org.example' },
      { id: 'user-ben', emailHash: 'legacy:ben@org.example' },
    ] as never)

    const result = await resolveStaffUserIdsByEmail(em, scope, [
      ' Ada@Org.Example ',
      'ben@org.example',
      'alice@client.example',
    ])

    expect(result).toEqual(
      new Map([
        ['ada@org.example', 'user-ada'],
        ['ben@org.example', 'user-ben'],
      ]),
    )
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(1)
    const [passedEm, entity, where, options, decryptionScope] = mockFindWithDecryption.mock.calls[0]
    expect(passedEm).toBe(em)
    expect(entity).toBe(User)
    expect(where).toEqual({
      emailHash: {
        $in: [
          'keyed:ada@org.example',
          'legacy:ada@org.example',
          'keyed:ben@org.example',
          'legacy:ben@org.example',
          'keyed:alice@client.example',
          'legacy:alice@client.example',
        ],
      },
      tenantId,
      deletedAt: null,
    })
    expect(options).toEqual({ fields: ['id', 'emailHash'] })
    expect(decryptionScope).toBe(scope)
  })

  it('searches the whole tenant, not only the request organization', async () => {
    mockFindWithDecryption.mockResolvedValue([] as never)
    await resolveStaffUserIdsByEmail(em, scope, ['ada@org.example'])
    const where = mockFindWithDecryption.mock.calls[0][2] as Record<string, unknown>
    expect(Object.keys(where).sort()).toEqual(['deletedAt', 'emailHash', 'tenantId'])
  })

  it('hashes a repeated address once', async () => {
    mockFindWithDecryption.mockResolvedValue([] as never)
    await resolveStaffUserIdsByEmail(em, scope, ['ada@org.example', 'ADA@org.example', ' ada@org.example'])
    expect(mockFindWithDecryption.mock.calls[0][2]).toMatchObject({
      emailHash: { $in: ['keyed:ada@org.example', 'legacy:ada@org.example'] },
    })
  })

  it('keeps the first user when two rows resolve to one address', async () => {
    mockFindWithDecryption.mockResolvedValue([
      { id: 'user-ada', emailHash: 'keyed:ada@org.example' },
      { id: 'user-ada-duplicate', emailHash: 'legacy:ada@org.example' },
    ] as never)
    const result = await resolveStaffUserIdsByEmail(em, scope, ['ada@org.example'])
    expect(result).toEqual(new Map([['ada@org.example', 'user-ada']]))
  })

  it('ignores returned rows whose hash was not asked for', async () => {
    mockFindWithDecryption.mockResolvedValue([
      { id: 'user-stray', emailHash: 'keyed:stray@org.example' },
      { id: 'user-nohash', emailHash: null },
    ] as never)
    const result = await resolveStaffUserIdsByEmail(em, scope, ['ada@org.example'])
    expect(result.size).toBe(0)
  })

  it.each([
    ['an empty list', []],
    ['only blank and missing addresses', [null, undefined, '', '   ']],
  ])('runs no query for %s', async (_label, addresses) => {
    const result = await resolveStaffUserIdsByEmail(em, scope, addresses)
    expect(result.size).toBe(0)
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })
})

describe('cleanupEmailThreadSummariesForEntity', () => {
  function buildContext(options: {
    deletedRows: number
    indexedOrganizations?: string[]
    eventBus?: EmailThreadSummaryEventBus | 'unregistered'
    eventScope?: { tenantId: string | null; organizationId?: string | null }
  }) {
    const { em, queries } = createFakeDatabase((query) =>
      query.sql.startsWith('delete')
        ? { numAffectedRows: BigInt(options.deletedRows) }
        : { rows: (options.indexedOrganizations ?? []).map((id) => ({ organization_id: id })) },
    )
    const resolve = jest.fn((name: string) => {
      if (name === 'em') return em
      if (name === 'eventBus' && options.eventBus && options.eventBus !== 'unregistered') return options.eventBus
      throw new Error(`[internal] ${name} is not registered`)
    })
    const ctx = {
      resolve: resolve as unknown as <T = unknown>(name: string) => T,
      eventScope: options.eventScope,
    }
    return { ctx, resolve, queries }
  }

  it('deletes the record summaries and purges the index of that organization', async () => {
    const { eventBus, emitEvent } = buildEventBus()
    const { ctx, queries } = buildContext({ deletedRows: 2, indexedOrganizations: [organizationId], eventBus })

    await cleanupEmailThreadSummariesForEntity({ entityId, tenantId, organizationId }, ctx)

    expect(queries.map((query) => query.sql.split(' ')[0])).toEqual(['delete', 'select'])
    expect(queries[0].parameters).toEqual([tenantId, organizationId, entityId])
    expect(queries[1].parameters).toEqual([SUMMARY_ENTITY_TYPE, tenantId, organizationId])
    expect(emitEvent).toHaveBeenCalledTimes(1)
    expect(emitEvent).toHaveBeenCalledWith(
      'query_index.purge',
      { entityType: SUMMARY_ENTITY_TYPE, tenantId, organizationId },
      { persistent: true, tenantId, organizationId },
    )
  })

  it('emits no purge when the index holds no summary doc', async () => {
    const { eventBus, emitEvent } = buildEventBus()
    const { ctx } = buildContext({ deletedRows: 2, indexedOrganizations: [], eventBus })
    await cleanupEmailThreadSummariesForEntity({ entityId, tenantId, organizationId }, ctx)
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('skips the index lookup and the event bus when no row was removed', async () => {
    const { eventBus, emitEvent } = buildEventBus()
    const { ctx, resolve, queries } = buildContext({ deletedRows: 0, indexedOrganizations: [organizationId], eventBus })

    await cleanupEmailThreadSummariesForEntity({ entityId, tenantId, organizationId }, ctx)

    expect(queries).toHaveLength(1)
    expect(resolve).not.toHaveBeenCalledWith('eventBus')
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('still deletes when no event bus is registered', async () => {
    const { ctx, queries } = buildContext({ deletedRows: 3, eventBus: 'unregistered' })
    await expect(
      cleanupEmailThreadSummariesForEntity({ entityId, tenantId, organizationId }, ctx),
    ).resolves.toBeUndefined()
    expect(queries).toHaveLength(1)
    expect(queries[0].sql.startsWith('delete')).toBe(true)
  })

  it('prefers the trusted event scope over the payload scope', async () => {
    const { ctx, queries } = buildContext({
      deletedRows: 0,
      eventScope: { tenantId, organizationId },
    })
    await cleanupEmailThreadSummariesForEntity(
      { entityId, tenantId: 'payload-tenant', organizationId: 'payload-organization' },
      ctx,
    )
    expect(queries[0].parameters).toEqual([tenantId, organizationId, entityId])
  })

  it.each([
    ['the tenant', { entityId, organizationId }],
    ['the organization', { entityId, tenantId }],
    ['the record id', { tenantId, organizationId }],
  ])('does nothing when %s is missing', async (_label, payload) => {
    const { ctx, resolve, queries } = buildContext({ deletedRows: 1 })
    await cleanupEmailThreadSummariesForEntity(payload, ctx)
    expect(resolve).not.toHaveBeenCalled()
    expect(queries).toHaveLength(0)
  })
})

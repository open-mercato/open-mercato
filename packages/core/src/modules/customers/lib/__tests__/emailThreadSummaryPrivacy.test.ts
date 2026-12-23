import type { EntityManager } from '@mikro-orm/postgresql'
import type {
  PrivacyErasureRecordRef,
  PrivacyPostEraseContext,
  PrivacyScope,
} from '@open-mercato/shared/modules/privacy'
import {
  createCustomersEmailThreadSummaryPrivacyHandler,
  type EmailThreadSummaryPrivacyOps,
} from '../emailThreadSummaryPrivacy'
import type { EmailThreadSummaryEventBus } from '../emailThreadSummaryStore'

const tenantId = '00000000-0000-4000-8000-000000000001'
const organizationId = '00000000-0000-4000-8000-000000000002'

const em = { marker: 'entity-manager' } as unknown as EntityManager
const eventBus: EmailThreadSummaryEventBus = { emitEvent: jest.fn(async () => undefined) }

function ref(entityType: string): PrivacyErasureRecordRef {
  return { entityType, recordId: '00000000-0000-4000-8000-0000000000aa', organizationId }
}

function buildContext(
  refs: Partial<Pick<PrivacyPostEraseContext, 'touchedRefs' | 'deletedRefs' | 'anonymizedRefs'>>,
  scope: PrivacyScope = { tenantId, organizationId },
): PrivacyPostEraseContext {
  return {
    scope,
    mode: 'anonymize',
    subjects: [{ kind: 'customers:person', id: '00000000-0000-4000-8000-000000000020' }],
    touchedRefs: [],
    deletedRefs: [],
    anonymizedRefs: [],
    filesToDelete: [],
    ...refs,
  }
}

function buildHarness(options: { storedRows?: number; resolvedBus?: EmailThreadSummaryEventBus | null } = {}) {
  const storedRows = options.storedRows ?? 0
  const calls: string[] = []
  const ops = {
    countEmailThreadSummaries: jest.fn(async () => {
      calls.push('count')
      return storedRows
    }),
    bumpEpochAndPurgeEmailThreadSummaries: jest.fn(async () => {
      calls.push('purge')
      return storedRows
    }),
    emitEmailThreadSummaryIndexPurge: jest.fn(async () => {
      calls.push('index-purge')
      return 0
    }),
  } satisfies EmailThreadSummaryPrivacyOps
  const resolveEventBus = jest.fn(() => (options.resolvedBus === undefined ? eventBus : options.resolvedBus))
  const handler = createCustomersEmailThreadSummaryPrivacyHandler(em, resolveEventBus, ops)
  return { handler, ops, resolveEventBus, calls }
}

const emptyResult = {
  deleted: 0,
  anonymized: 0,
  retained: [],
  touched: [],
  filesToDelete: [],
  tableBreakdown: [],
  pending: null,
}

describe('customersEmailThreadSummaryPrivacyHandler.postErase', () => {
  it.each([
    ['a CRM record', 'customers:customer_entity'],
    ['a CRM interaction', 'customers:customer_interaction'],
    ['a message only', 'messages:message'],
    ['a channel link only', 'communication_channels:message_channel_link'],
  ])('bumps the epoch and purges the scope when the erasure touched %s', async (_label, entityType) => {
    const { handler, ops } = buildHarness({ storedRows: 4 })

    const result = await handler.postErase(buildContext({ touchedRefs: [ref(entityType)] }), { dryRun: false })

    expect(ops.bumpEpochAndPurgeEmailThreadSummaries).toHaveBeenCalledTimes(1)
    expect(ops.bumpEpochAndPurgeEmailThreadSummaries).toHaveBeenCalledWith(em, { tenantId, organizationId })
    expect(ops.countEmailThreadSummaries).not.toHaveBeenCalled()
    expect(result.tableBreakdown).toEqual([
      { table: 'customer_email_thread_summaries', action: 'delete', count: 4 },
    ])
  })

  it.each(['touchedRefs', 'deletedRefs', 'anonymizedRefs'] as const)(
    'reads the erased records from %s',
    async (refList) => {
      const { handler, ops } = buildHarness({ storedRows: 1 })
      await handler.postErase(buildContext({ [refList]: [ref('messages:message')] }), { dryRun: false })
      expect(ops.bumpEpochAndPurgeEmailThreadSummaries).toHaveBeenCalledTimes(1)
    },
  )

  it('purges when a relevant ref sits among unrelated ones', async () => {
    const { handler, ops } = buildHarness({ storedRows: 2 })
    await handler.postErase(
      buildContext({
        touchedRefs: [ref('sales:sales_order')],
        deletedRefs: [ref('attachments:attachment')],
        anonymizedRefs: [ref('auth:user'), ref('communication_channels:communication_channel')],
      }),
      { dryRun: false },
    )
    expect(ops.bumpEpochAndPurgeEmailThreadSummaries).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['no refs at all', []],
    ['only unrelated refs', [ref('sales:sales_order'), ref('auth:user'), ref('attachments:attachment')]],
    ['a module whose id merely contains a source name', [ref('portal_customers:profile'), ref('inbox_messages:message')]],
  ])('does nothing for %s, in execution and in dry-run', async (_label, refs) => {
    const { handler, ops, resolveEventBus } = buildHarness({ storedRows: 9 })

    const executed = await handler.postErase(buildContext({ touchedRefs: refs }), { dryRun: false })
    const previewed = await handler.postErase(buildContext({ touchedRefs: refs }), { dryRun: true })

    expect(executed).toEqual(emptyResult)
    expect(previewed).toEqual(emptyResult)
    expect(ops.countEmailThreadSummaries).not.toHaveBeenCalled()
    expect(ops.bumpEpochAndPurgeEmailThreadSummaries).not.toHaveBeenCalled()
    expect(ops.emitEmailThreadSummaryIndexPurge).not.toHaveBeenCalled()
    expect(resolveEventBus).not.toHaveBeenCalled()
  })

  it('only counts in dry-run: no epoch bump, no purge, no index purge', async () => {
    const { handler, ops, resolveEventBus } = buildHarness({ storedRows: 7 })

    const result = await handler.postErase(
      buildContext({ anonymizedRefs: [ref('customers:customer_entity')] }),
      { dryRun: true },
    )

    expect(ops.countEmailThreadSummaries).toHaveBeenCalledTimes(1)
    expect(ops.countEmailThreadSummaries).toHaveBeenCalledWith(em, { tenantId, organizationId })
    expect(ops.bumpEpochAndPurgeEmailThreadSummaries).not.toHaveBeenCalled()
    expect(ops.emitEmailThreadSummaryIndexPurge).not.toHaveBeenCalled()
    expect(resolveEventBus).not.toHaveBeenCalled()
    expect(result).toEqual({
      ...emptyResult,
      tableBreakdown: [{ table: 'customer_email_thread_summaries', action: 'delete', count: 7 }],
    })
  })

  it('reports deleted 0 and anonymized 0 in execution, with the purged rows only in the table breakdown', async () => {
    const { handler } = buildHarness({ storedRows: 5 })

    const result = await handler.postErase(
      buildContext({ deletedRefs: [ref('customers:customer_entity')] }),
      { dryRun: false },
    )

    expect(result).toEqual({
      ...emptyResult,
      tableBreakdown: [{ table: 'customer_email_thread_summaries', action: 'delete', count: 5 }],
    })
  })

  it('keeps every digest-hashed field identical before and after a colleague generates a summary', async () => {
    const context = buildContext({ touchedRefs: [ref('customers:customer_entity')] })
    const before = await buildHarness({ storedRows: 0 }).handler.postErase(context, { dryRun: true })
    const after = await buildHarness({ storedRows: 3 }).handler.postErase(context, { dryRun: true })

    const { tableBreakdown: breakdownBefore, ...hashedBefore } = before
    const { tableBreakdown: breakdownAfter, ...hashedAfter } = after
    expect(hashedAfter).toEqual(hashedBefore)
    expect(hashedBefore).toMatchObject({ deleted: 0, anonymized: 0, retained: [] })
    expect(breakdownBefore).toEqual([])
    expect(breakdownAfter).toEqual([{ table: 'customer_email_thread_summaries', action: 'delete', count: 3 }])
  })

  it('omits the table breakdown when the scope held no summary', async () => {
    const { handler, ops } = buildHarness({ storedRows: 0 })
    const result = await handler.postErase(
      buildContext({ touchedRefs: [ref('messages:message')] }),
      { dryRun: false },
    )
    expect(result).toEqual(emptyResult)
    expect(ops.bumpEpochAndPurgeEmailThreadSummaries).toHaveBeenCalledTimes(1)
    expect(ops.emitEmailThreadSummaryIndexPurge).toHaveBeenCalledTimes(1)
  })

  it('passes an organization scope through to the count, the purge and the index purge', async () => {
    const { handler, ops } = buildHarness({ storedRows: 1 })
    const context = buildContext({ touchedRefs: [ref('customers:customer_entity')] }, { tenantId, organizationId })

    await handler.postErase(context, { dryRun: true })
    await handler.postErase(context, { dryRun: false })

    const scope = { tenantId, organizationId }
    expect(ops.countEmailThreadSummaries).toHaveBeenCalledWith(em, scope)
    expect(ops.bumpEpochAndPurgeEmailThreadSummaries).toHaveBeenCalledWith(em, scope)
    expect(ops.emitEmailThreadSummaryIndexPurge).toHaveBeenCalledWith(em, eventBus, scope)
  })

  it('passes a tenant-wide scope through with no organization', async () => {
    const { handler, ops } = buildHarness({ storedRows: 1 })
    const context = buildContext({ touchedRefs: [ref('customers:customer_entity')] }, { tenantId })

    await handler.postErase(context, { dryRun: true })
    await handler.postErase(context, { dryRun: false })

    const scope = { tenantId, organizationId: null }
    expect(ops.countEmailThreadSummaries).toHaveBeenCalledWith(em, scope)
    expect(ops.bumpEpochAndPurgeEmailThreadSummaries).toHaveBeenCalledWith(em, scope)
    expect(ops.emitEmailThreadSummaryIndexPurge).toHaveBeenCalledWith(em, eventBus, scope)
  })

  it('purges the query index after the rows are gone, with the resolved event bus', async () => {
    const { handler, ops, resolveEventBus, calls } = buildHarness({ storedRows: 2 })

    await handler.postErase(buildContext({ touchedRefs: [ref('customers:customer_entity')] }), { dryRun: false })

    expect(calls).toEqual(['purge', 'index-purge'])
    expect(resolveEventBus).toHaveBeenCalledTimes(1)
    expect(ops.emitEmailThreadSummaryIndexPurge).toHaveBeenCalledTimes(1)
    const [passedEm, passedBus, passedScope] = ops.emitEmailThreadSummaryIndexPurge.mock.calls[0] as unknown[]
    expect(passedEm).toBe(em)
    expect(passedBus).toBe(eventBus)
    expect(passedScope).toEqual({ tenantId, organizationId })
  })

  it('hands a missing event bus to the index purge as null instead of failing the erasure', async () => {
    const { handler, ops } = buildHarness({ storedRows: 2, resolvedBus: null })

    const result = await handler.postErase(
      buildContext({ touchedRefs: [ref('customers:customer_entity')] }),
      { dryRun: false },
    )

    expect(ops.emitEmailThreadSummaryIndexPurge).toHaveBeenCalledWith(em, null, { tenantId, organizationId })
    expect(result.tableBreakdown).toEqual([
      { table: 'customer_email_thread_summaries', action: 'delete', count: 2 },
    ])
  })

  it('does not purge the index when the row purge fails', async () => {
    const { handler, ops } = buildHarness({ storedRows: 2 })
    ops.bumpEpochAndPurgeEmailThreadSummaries.mockRejectedValueOnce(new Error('[internal] purge failed'))

    await expect(
      handler.postErase(buildContext({ touchedRefs: [ref('customers:customer_entity')] }), { dryRun: false }),
    ).rejects.toThrow('[internal] purge failed')
    expect(ops.emitEmailThreadSummaryIndexPurge).not.toHaveBeenCalled()
  })
})

import { Meilisearch } from 'meilisearch'
import { createMeilisearchDriver } from '../../../../fulltext/drivers/meilisearch'
import { SearchIndexer } from '../../../../indexer/search-indexer'
import { createSearchDeleteSubscriber } from '../../../../indexer/subscribers/delete'
import { SearchService } from '../../../../service'
import { FullTextSearchStrategy } from '../../../../strategies/fulltext.strategy'
import { VectorSearchStrategy } from '../../../../strategies/vector.strategy'
import { createSearchPrivacyHandler } from '../privacy'

jest.mock('meilisearch', () => ({ Meilisearch: jest.fn() }))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PERSON_A = '44444444-4444-4444-8444-444444444444'
const PERSON_B = '55555555-5555-4555-8555-555555555555'

describe('search postErase driver', () => {
  it('deletes all touched refs and re-indexes ONLY anonymizedRefs', async () => {
    const searchService = { delete: jest.fn(async () => undefined) }
    const searchIndexer = { indexRecordById: jest.fn(async () => ({ action: 'indexed' as const })) }
    const handler = createSearchPrivacyHandler({ searchService, searchIndexer })

    const refA = { entityType: 'customers:customer_entity', recordId: PERSON_A, organizationId: ORG_ID }
    const refB = { entityType: 'customers:customer_entity', recordId: PERSON_B, organizationId: ORG_ID }

    const result = await handler.postErase(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        mode: 'hard_delete',
        subjects: [],
        touchedRefs: [refA, refB],
        deletedRefs: [refB],
        anonymizedRefs: [refA],
        filesToDelete: [],
      },
      { dryRun: false, mode: 'hard_delete' },
    )

    expect(searchService.delete).toHaveBeenCalledTimes(2)
    expect(searchService.delete).toHaveBeenCalledWith(
      refA.entityType, PERSON_A, TENANT_ID, { requireAcknowledgement: true },
    )
    expect(searchIndexer.indexRecordById).toHaveBeenCalledTimes(1)
    expect(searchIndexer.indexRecordById).toHaveBeenCalledWith({
      entityId: 'customers:customer_entity',
      recordId: PERSON_A,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect(result.deleted).toBe(1)
    expect(result.anonymized).toBe(1)
    expect(result.pending).toBeNull()
  })

  it('returns failed refs in pending when a search provider is unreachable, then converges on retry', async () => {
    let failB = true
    const searchService = {
      delete: jest.fn(async (_entityId: string, recordId: string) => {
        if (failB && recordId === PERSON_B) throw new Error('Meilisearch unreachable')
      }),
    }
    const handler = createSearchPrivacyHandler({ searchService, searchIndexer: null })

    const refA = { entityType: 'customers:customer_entity', recordId: PERSON_A, organizationId: ORG_ID }
    const refB = { entityType: 'customers:customer_entity', recordId: PERSON_B, organizationId: ORG_ID }

    const first = await handler.postErase(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        mode: 'hard_delete',
        subjects: [],
        touchedRefs: [refA, refB],
        deletedRefs: [refA, refB],
        anonymizedRefs: [],
        filesToDelete: [],
      },
      { dryRun: false, mode: 'hard_delete' },
    )

    expect(first.deleted).toBe(1)
    expect(first.pending).toEqual({ refs: [refB] })

    failB = false
    const retry = await handler.postErase(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        mode: 'hard_delete',
        subjects: [],
        touchedRefs: [refA, refB],
        deletedRefs: [refA, refB],
        anonymizedRefs: [],
        filesToDelete: [],
      },
      { dryRun: false, mode: 'hard_delete', previousPending: first.pending },
    )

    expect(retry.deleted).toBe(1)
    expect(retry.pending).toBeNull()
    expect(searchService.delete).toHaveBeenCalledTimes(3)
  })

  it('keeps Meilisearch refs pending on timeout and failure until a retry is acknowledged', async () => {
    const deleteDocument = jest.fn()
      .mockResolvedValueOnce({ taskUid: 41, status: 'enqueued' })
      .mockResolvedValueOnce({ taskUid: 42, status: 'enqueued' })
      .mockResolvedValueOnce({ taskUid: 43, status: 'enqueued' })
    const waitForTask = jest.fn()
      .mockRejectedValueOnce(new Error('Task still enqueued when polling timed out'))
      .mockResolvedValueOnce({ uid: 42, status: 'failed' })
      .mockResolvedValueOnce({ uid: 43, status: 'succeeded' })
    jest.mocked(Meilisearch).mockImplementation(() => ({
      health: jest.fn().mockRejectedValue(new Error('Health probe unavailable')),
      index: jest.fn(() => ({ deleteDocument })),
      tasks: { waitForTask },
    }) as unknown as Meilisearch)

    const strategy = new FullTextSearchStrategy(createMeilisearchDriver({ host: 'http://meilisearch.test' }))
    const searchService = new SearchService({ strategies: [strategy] })
    const handler = createSearchPrivacyHandler({ searchService })
    const ref = { entityType: 'customers:customer_entity', recordId: PERSON_A, organizationId: ORG_ID }
    const context = {
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      mode: 'hard_delete' as const,
      subjects: [],
      touchedRefs: [ref],
      deletedRefs: [ref],
      anonymizedRefs: [],
      filesToDelete: [],
    }

    const queued = await handler.postErase(context, { dryRun: false })
    expect(queued).toMatchObject({ deleted: 0, pending: { refs: [ref] } })

    const failed = await handler.postErase(context, { dryRun: false, previousPending: queued.pending })
    expect(failed).toMatchObject({ deleted: 0, pending: { refs: [ref] } })

    const acknowledged = await handler.postErase(context, { dryRun: false, previousPending: failed.pending })
    expect(acknowledged).toMatchObject({ deleted: 1, pending: null })
    expect(waitForTask.mock.calls.map(([uid]) => uid)).toEqual([41, 42, 43])
    expect(deleteDocument).toHaveBeenCalledTimes(3)
  })

  it.each([false, true])('acknowledges vector deletion with embedding availability %s and retries backend outages', async (available) => {
    const ensureReady = jest.fn()
      .mockRejectedValueOnce(new Error('Vector store unreachable'))
      .mockResolvedValueOnce(undefined)
    const deleteVector = jest.fn().mockResolvedValue(undefined)
    const createEmbedding = jest.fn()
    const strategy = new VectorSearchStrategy({ available, createEmbedding }, {
      id: 'pgvector',
      isHealthy: jest.fn().mockResolvedValue(false),
      ensureReady,
      delete: deleteVector,
      upsert: jest.fn(),
      query: jest.fn(),
      getChecksum: jest.fn(),
    })
    const searchService = new SearchService({ strategies: [strategy] })
    const handler = createSearchPrivacyHandler({ searchService })
    const ref = { entityType: 'customers:customer_entity', recordId: PERSON_A, organizationId: ORG_ID }
    const context = {
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      mode: 'hard_delete' as const,
      subjects: [],
      touchedRefs: [ref],
      deletedRefs: [ref],
      anonymizedRefs: [],
      filesToDelete: [],
    }

    expect(await searchService.isStrategyAvailable('vector')).toBe(false)
    const failed = await handler.postErase(context, { dryRun: false })
    expect(failed).toMatchObject({ deleted: 0, pending: { refs: [ref] } })
    expect(deleteVector).not.toHaveBeenCalled()

    const retry = await handler.postErase(context, { dryRun: false, previousPending: failed.pending })
    expect(retry).toMatchObject({ deleted: 1, pending: null })
    expect(ensureReady).toHaveBeenCalledTimes(2)
    expect(deleteVector).toHaveBeenCalledWith(ref.entityType, PERSON_A, TENANT_ID)
    expect(createEmbedding).not.toHaveBeenCalled()
  })

  it('propagates an acknowledged delete failure from the search subscriber to its caller', async () => {
    const searchService = new SearchService({ strategies: [] })
    const deleteRecord = jest.spyOn(searchService, 'delete').mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Search deletion failed'))
    const subscribe = createSearchDeleteSubscriber(new SearchIndexer(searchService, [
      { entities: [{ entityId: 'attachments:attachment_document_section' }] },
    ]))
    const payload = { entityId: 'attachments:attachment_document_section', recordId: PERSON_A, tenantId: TENANT_ID }
    const acknowledgedPayload = { ...payload, requireAcknowledgement: true }

    await subscribe(payload)
    await expect(subscribe(acknowledgedPayload)).rejects.toThrow('Search deletion failed')

    expect(deleteRecord).toHaveBeenNthCalledWith(1, payload.entityId, PERSON_A, TENANT_ID)
    expect(deleteRecord).toHaveBeenNthCalledWith(2, payload.entityId, PERSON_A, TENANT_ID, { requireAcknowledgement: true })
  })
})

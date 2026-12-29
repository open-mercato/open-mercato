import type { EntityManager } from '@mikro-orm/postgresql'
import { createQueryIndexPrivacyHandler } from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PERSON_A = '44444444-4444-4444-8444-444444444444'
const PERSON_B = '55555555-5555-4555-8555-555555555555'

describe('query_index postErase driver', () => {
  it('deletes all touched refs and rebuilds ONLY anonymizedRefs (never deletedRefs)', async () => {
    const markDeleted = jest.fn(async () => ({ wasActive: true }))
    const upsertIndexRow = jest.fn(async () => ({ created: false, updated: true, skipped: false }))
    const handler = createQueryIndexPrivacyHandler({} as EntityManager, {
      markDeleted: markDeleted as never,
      upsertIndexRow: upsertIndexRow as never,
    })

    const refA = { entityType: 'customers:customer_entity', recordId: PERSON_A, organizationId: ORG_ID }
    const refB = { entityType: 'customers:customer_entity', recordId: PERSON_B, organizationId: ORG_ID }

    const result = await handler.postErase(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        mode: 'hard_delete',
        subjects: [
          { kind: 'customers:person', id: PERSON_A },
          { kind: 'customers:person', id: PERSON_B },
        ],
        touchedRefs: [refA, refB],
        deletedRefs: [refB],
        anonymizedRefs: [refA],
        filesToDelete: [],
      },
      { dryRun: false, mode: 'hard_delete' },
    )

    expect(markDeleted).toHaveBeenCalledTimes(2)
    expect(upsertIndexRow).toHaveBeenCalledTimes(1)
    expect(upsertIndexRow).toHaveBeenCalledWith(expect.anything(), {
      entityType: 'customers:customer_entity',
      recordId: PERSON_A,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
    })
    expect(result.deleted).toBe(1)
    expect(result.anonymized).toBe(1)
    expect(result.pending).toBeNull()
  })

  it('captures failing refs in pending for idempotent retry', async () => {
    const markDeleted = jest.fn(async (_em: unknown, args: { recordId: string }) => {
      if (args.recordId === PERSON_B) throw new Error('db lock timeout')
      return { wasActive: true }
    })
    const upsertIndexRow = jest.fn(async () => ({ created: false, updated: true, skipped: false }))
    const handler = createQueryIndexPrivacyHandler({} as EntityManager, {
      markDeleted: markDeleted as never,
      upsertIndexRow: upsertIndexRow as never,
    })

    const refA = { entityType: 'customers:customer_entity', recordId: PERSON_A, organizationId: ORG_ID }
    const refB = { entityType: 'customers:customer_entity', recordId: PERSON_B, organizationId: ORG_ID }

    const result = await handler.postErase(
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

    expect(result.deleted).toBe(1)
    expect(result.pending).toEqual({ refs: [refB] })
  })
})

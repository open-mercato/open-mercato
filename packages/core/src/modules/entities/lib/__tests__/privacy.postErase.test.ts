import type { EntityManager } from '@mikro-orm/postgresql'
import { createEntitiesPrivacyHandler, createEntitiesPrivacyService, mapSubjectKindToEntityIds } from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG_ID = '33333333-3333-4333-8333-333333333333'
const PERSON_ID = '44444444-4444-4444-8444-444444444444'

describe('entities postErase driver', () => {
  it('hard-deletes custom_field_values for scoped refs and skips cross-org refs', async () => {
    const em = {
      count: jest.fn(async () => 3),
      nativeDelete: jest.fn(async () => 3),
      find: jest.fn(async () => []),
    } as unknown as EntityManager

    const service = createEntitiesPrivacyService(em)
    const handler = createEntitiesPrivacyHandler(em, service, null, { subjectLinks: [] })

    const dryRun = await handler.postErase!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        mode: 'hard_delete',
        subjects: [{ kind: 'customers:person', id: PERSON_ID }],
        touchedRefs: [{ entityType: 'customers:customer_entity', recordId: PERSON_ID, organizationId: ORG_ID }],
        deletedRefs: [{ entityType: 'customers:customer_entity', recordId: PERSON_ID, organizationId: ORG_ID }],
        anonymizedRefs: [],
        filesToDelete: [],
      },
      { dryRun: true, mode: 'hard_delete' },
    )
    expect(dryRun.deleted).toBe(3)
    expect((em.nativeDelete as jest.Mock)).not.toHaveBeenCalled()

    const applied = await handler.postErase!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        mode: 'hard_delete',
        subjects: [{ kind: 'customers:person', id: PERSON_ID }],
        touchedRefs: [
          { entityType: 'customers:customer_entity', recordId: PERSON_ID, organizationId: ORG_ID },
          { entityType: 'customers:customer_entity', recordId: 'foreign-rec', organizationId: OTHER_ORG_ID },
        ],
        deletedRefs: [{ entityType: 'customers:customer_entity', recordId: PERSON_ID, organizationId: ORG_ID }],
        anonymizedRefs: [],
        filesToDelete: [],
      },
      { dryRun: false, mode: 'hard_delete' },
    )
    expect(applied.deleted).toBe(3)
    expect(applied.pending).toBeNull()
    expect(applied.tableBreakdown).toEqual([{ table: 'custom_field_values', action: 'delete', count: 3 }])
    expect(em.nativeDelete).toHaveBeenCalledTimes(1)
  })

  it('never falls back to raw subject kind for unknown subject kinds in mapSubjectKindToEntityIds or postErase', async () => {
    expect(mapSubjectKindToEntityIds('sales:sales_order')).toEqual([])
    expect(mapSubjectKindToEntityIds('constructor')).toEqual([])
    expect(mapSubjectKindToEntityIds('customers:person')).toEqual(['customers:customer_entity'])

    const em = {
      count: jest.fn(async () => 0),
      nativeDelete: jest.fn(async () => 0),
      find: jest.fn(async () => []),
    } as unknown as EntityManager

    const service = createEntitiesPrivacyService(em)
    const handler = createEntitiesPrivacyHandler(em, service, null, { subjectLinks: [] })

    const result = await handler.postErase!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        mode: 'hard_delete',
        subjects: [{ kind: 'sales:sales_order', id: 'order-1' }],
        touchedRefs: [],
        deletedRefs: [],
        anonymizedRefs: [],
        filesToDelete: [],
      },
      { dryRun: false, mode: 'hard_delete' },
    )
    expect(result.deleted).toBe(0)
    expect(em.nativeDelete).not.toHaveBeenCalled()
  })
})

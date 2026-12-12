import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import snapshot from '../migrations/.snapshot-open-mercato.json'
import privacy from '../privacy'
import { CustomerGroupMembership } from '../data/entities'
import { createCustomerGroupsPrivacyHandler } from '../lib/privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PERSON_ID = '33333333-3333-4333-8333-333333333333'

describe('customer_groups privacy declaration', () => {
  it('validates and covers every snapshot table with zero extras', () => {
    const validated = validatePrivacyDeclaration('customer_groups', privacy)
    const snapshotTables = snapshot.tables.map((t) => t.name).sort()
    const declared = [
      ...validated.dataClasses.flatMap((dc) => dc.tables),
      ...Object.keys(validated.exemptTables ?? {}),
    ].sort()
    expect(declared).toEqual(snapshotTables)
  })
})

describe('createCustomerGroupsPrivacyHandler', () => {
  it('finds, counts, exports, and deletes memberships for a person', async () => {
    const membership = {
      id: 'mem-1',
      tenantId: TENANT_ID,
      organizationId: null,
      groupId: 'grp-vip',
      customerId: PERSON_ID,
      source: 'manual',
      notes: 'VIP tier assigned by rep',
      validFrom: new Date('2026-01-01T00:00:00Z'),
      validUntil: null,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      deletedAt: null,
    }

    const nativeDelete = jest.fn(async () => 1)
    const em: Record<string, unknown> = {
      find: jest.fn(async (entity: unknown) => (entity === CustomerGroupMembership ? [membership] : [])),
      count: jest.fn(async () => 1),
      nativeDelete,
      fork() {
        return em
      },
      transactional: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(em)),
    }

    const handler = createCustomerGroupsPrivacyHandler(em as never)

    const subjects = await handler.findSubjects!(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      { identifiers: [{ kind: 'person_id', value: PERSON_ID }] },
    )
    expect(subjects).toEqual([{ kind: 'customers:person', id: PERSON_ID }])

    const count = await handler.countSubject!({
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      subject: { kind: 'customers:person', id: PERSON_ID },
      lookup: {},
    })
    expect(count).toEqual({
      sections: [{ key: 'customer_group_memberships', records: 1 }],
      files: 0,
    })

    const exported = await handler.exportSubject({
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      subject: { kind: 'customers:person', id: PERSON_ID },
      lookup: {},
    })
    expect(exported.sections).toEqual([
      {
        key: 'customer_group_memberships',
        records: [
          expect.objectContaining({
            id: 'mem-1',
            groupId: 'grp-vip',
            customerId: PERSON_ID,
            notes: 'VIP tier assigned by rep',
          }),
        ],
      },
    ])

    const dry = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        subject: { kind: 'customers:person', id: PERSON_ID },
        lookup: {},
      },
      { dryRun: true, mode: 'hard_delete' },
    )
    expect(dry.deleted).toBe(1)
    expect(nativeDelete).not.toHaveBeenCalled()

    const res = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        subject: { kind: 'customers:person', id: PERSON_ID },
        lookup: {},
      },
      { dryRun: false, mode: 'hard_delete' },
    )
    expect(res.deleted).toBe(1)
    expect(res.anonymized).toBe(0)
    expect(res.deletedRefs).toEqual([
      {
        entityType: 'customer_groups:customer_group_membership',
        recordId: 'mem-1',
        organizationId: null,
      },
    ])
    expect(nativeDelete).toHaveBeenCalledWith(CustomerGroupMembership, expect.any(Object))
  })
})

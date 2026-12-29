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
  it('retains a staff assignment with its required root and preserves the other customer membership on replay', async () => {
    const staffId = '44444444-4444-4444-8444-444444444444'
    const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
    const subject = { kind: 'auth:user', id: staffId }
    const lookup = { identifiers: [{ kind: 'user_id', value: staffId }] }
    const request = { scope, subject, lookup }
    const membership = { customerId: PERSON_ID, tenantId: TENANT_ID, organizationId: null, assignedByUserId: staffId }
    const nativeDelete = jest.fn()
    const count = jest.fn(async (_entity: unknown, where: {
      tenantId: string
      assignedByUserId: string
      $or: { organizationId: string | null }[]
    }) => Number(
      where.tenantId === membership.tenantId
      && where.assignedByUserId === membership.assignedByUserId
      && where.$or.some(({ organizationId }) => organizationId === membership.organizationId),
    ))
    const em = { count, nativeDelete, find: jest.fn(async () => [membership]) }
    const handler = createCustomerGroupsPrivacyHandler(em as never)
    let receipt: unknown
    const withReceipt = jest.fn(async (_operation: string, execute: (tx: unknown) => Promise<unknown>) => {
      receipt ??= await execute(em)
      return receipt
    })

    await expect(handler.findSubjects!(scope, lookup)).resolves.toEqual([subject])
    await expect(handler.countSubject!(request)).resolves.toMatchObject({
      sections: [{ key: 'customer_group_memberships', records: 1 }],
    })
    const retained = [{ table: 'customer_group_memberships', count: 1, disposition: 'retained_personal_data', requiresRootRef: subject }]
    await expect(handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete' })).resolves.toMatchObject({
      deleted: 0,
      retained,
      blockers: [{ reason: 'referential_integrity', canFallbackAnonymize: true, requiresRootRef: subject }],
    })
    await expect(handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete', fallbackToAnonymize: true }))
      .resolves.toMatchObject({ deleted: 0, retained, blockers: [] })

    const options = { dryRun: false, mode: 'hard_delete' as const, fallbackToAnonymize: true, execution: { withReceipt } as never }
    const first = await handler.eraseSubject!(request, options)
    expect(first).toMatchObject({ deleted: 0, retained, blockers: [] })
    const countCalls = count.mock.calls.length
    await expect(handler.eraseSubject!(request, options)).resolves.toEqual(first)
    expect(count).toHaveBeenCalledTimes(countCalls)
    expect(count).toHaveBeenCalledWith(CustomerGroupMembership, {
      tenantId: TENANT_ID, assignedByUserId: staffId, $or: [{ organizationId: ORG_ID }, { organizationId: null }],
    })
    await expect(handler.countSubject!({ ...request, scope: { ...scope, tenantId: PERSON_ID } }))
      .resolves.toMatchObject({ sections: [] })
    expect(nativeDelete).not.toHaveBeenCalled()
  })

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

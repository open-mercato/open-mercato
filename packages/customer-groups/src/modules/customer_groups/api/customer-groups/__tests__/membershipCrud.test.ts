jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn((opts: unknown) => ({ opts })),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))
const emitMock = jest.fn(async (..._args: unknown[]) => {})
jest.mock('../../../events', () => ({
  emitCustomerGroupsEvent: (...args: unknown[]) => emitMock(...args),
}))

import type { CrudCtx, CrudFactoryOptions } from '@open-mercato/shared/lib/crud/factory'
import { MetadataStorage, type EventArgs } from '@mikro-orm/core'
import {
  actorUserIdFromContext,
  membershipUpdateEvents,
  toMembershipUniqueConflict,
  createCustomerGroupMembership,
  updateCustomerGroupMembership,
  deleteCustomerGroupMembership,
} from '../../../commands/groupMemberships'
import { customerGroupMembershipCrud } from '../memberships/crud'
import { CustomerGroup, CustomerGroupMembership } from '../../../data/entities'

type RawInput = Record<string, unknown>
type MembershipCrudOptions = CrudFactoryOptions<RawInput, RawInput, Record<string, unknown>>

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const GROUP_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_GROUP_ID = '33333333-3333-4333-8333-333333333333'
const CUSTOMER_ID = '44444444-4444-4444-8444-444444444444'
const MEMBERSHIP_ID = '55555555-5555-4555-8555-555555555555'

const opts = (customerGroupMembershipCrud as unknown as { opts: MembershipCrudOptions }).opts

function makeMembership(overrides: Partial<CustomerGroupMembership> = {}): CustomerGroupMembership {
  return {
    id: MEMBERSHIP_ID,
    organizationId: null,
    tenantId: TENANT_ID,
    groupId: GROUP_ID,
    customerId: CUSTOMER_ID,
    source: 'manual',
    validFrom: null,
    validUntil: null,
    assignedByUserId: null,
    notes: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  } as CustomerGroupMembership
}

function createFakeEm(
  options: {
    liveGroupIds?: string[]
    membership?: CustomerGroupMembership | null
    visibleCustomerIds?: string[]
    customerOrganizationId?: string | null
    customerTablePresent?: boolean
    flushError?: unknown
  } = {},
) {
  const liveGroupIds = new Set(options.liveGroupIds ?? [GROUP_ID])
  const visibleCustomerIds = new Set(options.visibleCustomerIds ?? [CUSTOMER_ID])
  const customerTablePresent = options.customerTablePresent ?? true
  const execute = jest.fn(async (sql: string, params: string[]) => {
    if (sql.includes('to_regclass')) return [{ present: customerTablePresent }]
    if (sql.includes('from customer_groups')) return params.slice(1).map(() => ({ deleted_at: null }))
    if (sql.includes('from customer_group_memberships')) return options.membership ? [{
      group_id: options.membership.groupId, customer_id: options.membership.customerId, deleted_at: options.membership.deletedAt,
    }] : []
    return visibleCustomerIds.has(params[0]) ? [{ organization_id: options.customerOrganizationId ?? null }] : []
  })
  const em = {
    getConnection: () => ({ execute }),
    getTransactionContext: () => undefined,
    create: jest.fn((_entity: unknown, fields: Partial<CustomerGroupMembership>) => makeMembership(fields)),
    persist: jest.fn(),
    assign: Object.assign,
    execute,
    count: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === CustomerGroup) return liveGroupIds.has(String(where.id)) ? 1 : 0
      return 0
    }),
    findOne: jest.fn(async () => options.membership ?? null),
    refresh: jest.fn(async (entity: unknown) => entity),
    flush: jest.fn(async () => {
      if (options.flushError) throw options.flushError
    }),
    fork: () => em,
  }
  return em
}

function customerQueryCalls(em: ReturnType<typeof createFakeEm>) {
  return em.execute.mock.calls.filter(([sql]) => sql.includes('from customer_entities'))
}

function createCtx(em: unknown): CrudCtx {
  return {
    container: { resolve: (name: string) => (name === 'em' ? em : undefined) },
    auth: { tenantId: TENANT_ID, sub: 'user-1', orgId: null },
    organizationScope: null,
    selectedOrganizationId: null,
    organizationIds: null,
  } as unknown as CrudCtx
}

beforeEach(() => {
  emitMock.mockClear()
})

describe('customer group membership CRUD route', () => {
  it.each([
    ['beforeCreate', [{ deleted_at: null }], true],
    ['beforeUpdate', [{ deleted_at: new Date() }], false],
  ] as const)('locks the group during the ORM %s write hook', async (event, rows, isLive) => {
    const metadata = Object.values(MetadataStorage.getMetadata()).find((entry) => entry.className === CustomerGroupMembership.name)
    expect(metadata?.hooks[event]).toContain('assertLiveGroupForAssignment')
    const membership = Object.assign(new CustomerGroupMembership(), makeMembership())
    const transaction = {}
    const execute = jest.fn(async () => rows)
    const context = {
      em: { getConnection: () => ({ execute }), getTransactionContext: () => transaction },
    } as unknown as EventArgs<CustomerGroupMembership>

    const result = membership.assertLiveGroupForAssignment(context)
    if (isLive) await expect(result).resolves.toBeUndefined()
    else await expect(result).rejects.toMatchObject({ status: 400 })
    expect(execute).toHaveBeenCalledWith(expect.stringContaining('for update'), [TENANT_ID, GROUP_ID], 'all', transaction)
  })

  it('locks both groups in one ordered query before locking the reassigned membership', async () => {
    const membership = Object.assign(new CustomerGroupMembership(), makeMembership({ groupId: OTHER_GROUP_ID }))
    const transaction = {}
    const execute = jest.fn()
      .mockResolvedValueOnce([{ deleted_at: null }, { deleted_at: null }])
      .mockResolvedValueOnce([{ deleted_at: null, group_id: GROUP_ID, customer_id: CUSTOMER_ID }])
    const context = {
      em: { getConnection: () => ({ execute }), getTransactionContext: () => transaction },
      changeSet: { originalEntity: makeMembership() },
    } as unknown as EventArgs<CustomerGroupMembership>

    await membership.assertLiveGroupForAssignment(context)

    expect(execute).toHaveBeenCalledTimes(2)
    expect(execute).toHaveBeenNthCalledWith(1, expect.stringContaining('order by id for update'), [TENANT_ID, GROUP_ID, OTHER_GROUP_ID], 'all', transaction)
    expect(execute).toHaveBeenNthCalledWith(2, expect.stringContaining('from customer_group_memberships'), [TENANT_ID, MEMBERSHIP_ID], 'all', transaction)
  })

  it('rejects a group that is not live in the caller tenant', async () => {
    const em = createFakeEm({ liveGroupIds: [] })
    await expect(createCustomerGroupMembership.execute({ groupId: GROUP_ID, customerId: CUSTOMER_ID }, createCtx(em)))
      .rejects.toMatchObject({ status: 400 })
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('logs and undoes membership creation, attributing it to the caller', async () => {
    const actor = '88888888-8888-4888-8888-888888888888'
    const membership = makeMembership()
    const em = createFakeEm({ membership, customerOrganizationId: OTHER_GROUP_ID })
    em.create.mockImplementation((_entity, fields) => Object.assign(membership, fields))
    const ctx = { ...createCtx(em), auth: { ...createCtx(em).auth!, sub: actor } }
    const input = { groupId: GROUP_ID, customerId: CUSTOMER_ID, assignedByUserId: OTHER_GROUP_ID, organizationId: GROUP_ID }
    const result = await createCustomerGroupMembership.execute(input, ctx)
    expect(membership).toMatchObject({ organizationId: OTHER_GROUP_ID, assignedByUserId: actor, deletedAt: null })
    const log = await createCustomerGroupMembership.buildLog!({ input, result, ctx, snapshots: {} })
    await createCustomerGroupMembership.undo!({ input, ctx, logEntry: { commandPayload: log?.payload } })
    expect(membership.deletedAt).toBeInstanceOf(Date)
    expect(emitMock.mock.calls.map(([id]) => id)).toEqual([
      'customer_groups.membership.added', 'customer_groups.membership.removed',
    ])
  })

  it('logs and undoes an update, restoring its window and attribution', async () => {
    const validFrom = new Date('2026-01-02T00:00:00.000Z')
    const membership = makeMembership({ validFrom, notes: 'Original' })
    const em = createFakeEm({ membership })
    const ctx = createCtx(em)
    const input = { id: MEMBERSHIP_ID, validFrom: null, notes: 'Updated' }
    const result = await updateCustomerGroupMembership.execute(input, ctx)
    expect(membership).toMatchObject({ validFrom: null, notes: 'Updated' })
    const log = await updateCustomerGroupMembership.buildLog!({ input, result, ctx, snapshots: {} })
    await updateCustomerGroupMembership.undo!({ input, ctx, logEntry: { commandPayload: JSON.parse(JSON.stringify(log?.payload)) } })
    expect(membership).toMatchObject({ validFrom, notes: 'Original' })
  })

  it('logs and undoes removal while refreshing the membership index', async () => {
    const membership = makeMembership()
    const em = createFakeEm({ membership })
    const markOrmEntityChange = jest.fn()
    const ctx = {
      ...createCtx(em),
      container: { resolve: (name: string) => name === 'em' ? em : name === 'dataEngine' ? { markOrmEntityChange } : undefined },
    } as unknown as CrudCtx
    const input = { id: MEMBERSHIP_ID }
    const result = await deleteCustomerGroupMembership.execute(input, ctx)
    expect(membership.deletedAt).toBeInstanceOf(Date)
    const log = await deleteCustomerGroupMembership.buildLog!({ input, result, ctx, snapshots: {} })
    await deleteCustomerGroupMembership.undo!({ input, ctx, logEntry: { commandPayload: log?.payload } })
    expect(membership.deletedAt).toBeNull()
    expect(markOrmEntityChange.mock.calls.map(([mark]) => [mark.action, mark.indexer.entityType])).toEqual([
      ['deleted', 'customer_groups:customer_group_membership'], ['created', 'customer_groups:customer_group_membership'],
    ])
  })

  it('takes the shared customer locks of both customers before the group and membership row locks', async () => {
    const otherCustomer = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const em = createFakeEm({
      membership: makeMembership(), visibleCustomerIds: [CUSTOMER_ID, otherCustomer], customerOrganizationId: OTHER_GROUP_ID,
    })
    await updateCustomerGroupMembership.execute({ id: MEMBERSHIP_ID, customerId: otherCustomer }, createCtx(em))
    const statements = em.execute.mock.calls.map(([sql, params]) => ({ sql, params: JSON.stringify(params) }))
    const customerLocks = statements.flatMap(({ sql }, index) => (sql.includes('pg_advisory_xact_lock') ? [index] : []))
    const lockedKeys = customerLocks.map((index) => statements[index].params).join()
    expect(lockedKeys).toContain(CUSTOMER_ID)
    expect(lockedKeys).toContain(otherCustomer)
    const firstRowLock = statements.findIndex(({ sql }) => sql.includes('from customer_groups') || sql.includes('from customer_group_memberships'))
    expect(firstRowLock).toBeGreaterThan(Math.max(...customerLocks))
  })

  it('refuses the write when a merge moved the membership to another customer before the lock', async () => {
    const membership = makeMembership()
    const em = createFakeEm({ membership })
    em.refresh.mockImplementation(async (entity) => Object.assign(entity as object, { customerId: OTHER_GROUP_ID }))
    await expect(updateCustomerGroupMembership.execute({ id: MEMBERSHIP_ID, notes: 'Updated' }, createCtx(em)))
      .rejects.toMatchObject({ status: 409, body: { code: 'customer_reference_changed' } })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('records null for an API-key caller', () => {
    expect(actorUserIdFromContext({ ...createCtx(null), auth: { ...createCtx(null).auth!, sub: 'api_key:example', isApiKey: true } })).toBeNull()
  })

  describe('customer organization scope', () => {
    const ORG_A = '99999999-9999-4999-8999-999999999999'

    function scopedCtx(em: unknown, organizationIds: string[] | null): CrudCtx {
      return { ...createCtx(em), organizationIds } as unknown as CrudCtx
    }

    it('rejects creating a membership for a customer outside the caller organizations', async () => {
      const em = createFakeEm({ visibleCustomerIds: [] })

      await expect(
        createCustomerGroupMembership.execute({ groupId: GROUP_ID, customerId: CUSTOMER_ID }, scopedCtx(em, [ORG_A])),
      ).rejects.toMatchObject({ status: 400, body: { error: 'The selected customer does not exist.' } })
      const [sql, params] = customerQueryCalls(em).at(-1)!
      expect(sql).toContain('from customer_entities where id = ? and tenant_id = ? and deleted_at is null')
      expect(sql).toContain('organization_id in (?)')
      expect(params).toEqual([CUSTOMER_ID, TENANT_ID, ORG_A])
    })

    it('does not filter by organization for an unrestricted caller', async () => {
      const em = createFakeEm()

      await createCustomerGroupMembership.execute({ groupId: GROUP_ID, customerId: CUSTOMER_ID }, scopedCtx(em, null))

      const [sql, params] = customerQueryCalls(em)[0]
      expect(sql).not.toContain('organization_id in')
      expect(params).toEqual([CUSTOMER_ID, TENANT_ID])
    })

    it('treats a caller with no visible organization as seeing no customer', async () => {
      const em = createFakeEm()

      await expect(
        createCustomerGroupMembership.execute({ groupId: GROUP_ID, customerId: CUSTOMER_ID }, scopedCtx(em, [])),
      ).rejects.toMatchObject({ status: 400 })
      expect(em.execute).not.toHaveBeenCalled()
    })

    it('returns 404 when updating a membership whose customer is outside the caller organizations', async () => {
      const em = createFakeEm({ membership: makeMembership(), visibleCustomerIds: [] })

      await expect(
        updateCustomerGroupMembership.execute({ id: MEMBERSHIP_ID, validUntil: null }, scopedCtx(em, [ORG_A])),
      ).rejects.toMatchObject({ status: 404 })
    })

    it('rejects moving a membership onto a customer outside the caller organizations', async () => {
      const otherCustomer = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      const em = createFakeEm({ membership: makeMembership(), visibleCustomerIds: [CUSTOMER_ID] })

      await expect(
        updateCustomerGroupMembership.execute({ id: MEMBERSHIP_ID, customerId: otherCustomer }, scopedCtx(em, [ORG_A])),
      ).rejects.toMatchObject({ status: 400 })
    })

    it('returns 404 when deleting a membership whose customer is outside the caller organizations', async () => {
      const em = createFakeEm({ membership: makeMembership(), visibleCustomerIds: [] })

      await expect(deleteCustomerGroupMembership.execute({ id: MEMBERSHIP_ID }, scopedCtx(em, [ORG_A]))).rejects.toMatchObject({
        status: 404,
      })
    })

    it('returns 404 when listing the memberships of a customer outside the caller organizations', async () => {
      const em = createFakeEm({ visibleCustomerIds: [] })

      await expect(
        opts.hooks!.beforeList!({ page: 1, pageSize: 50, customerId: CUSTOMER_ID }, scopedCtx(em, [ORG_A])),
      ).rejects.toMatchObject({ status: 404 })
    })

    it('lists without a customer filter without a scope lookup', async () => {
      const em = createFakeEm()

      await opts.hooks!.beforeList!({ page: 1, pageSize: 50 }, scopedCtx(em, [ORG_A]))

      expect(em.execute).not.toHaveBeenCalled()
    })

    describe('list narrowing', () => {
      const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

      async function buildFilters(ctx: CrudCtx, query: Record<string, unknown> = {}) {
        return opts.list!.buildFilters!({ page: 1, pageSize: 50, ...query }, ctx) as Promise<Record<string, unknown>>
      }

      it('declares a customer join the scope filter can target', () => {
        expect(opts.list!.joins).toEqual([
          { alias: 'scope_customer', table: 'customer_entities', from: { field: 'customer_id' }, to: { field: 'id' }, type: 'inner' },
        ])
      })

      it('restricts an unfiltered list through the customer join, bound by organization count only', async () => {
        const em = createFakeEm()

        const filters = await buildFilters(scopedCtx(em, [ORG_A, ORG_B, ORG_A]))

        expect(filters).toEqual({ 'scope_customer.organization_id': { $in: [ORG_A, ORG_B] } })
        expect(customerQueryCalls(em)).toHaveLength(0)
      })

      it('keeps the group and id filters next to the scope restriction', async () => {
        const em = createFakeEm()

        const filters = await buildFilters(scopedCtx(em, [ORG_A]), { groupId: GROUP_ID, id: MEMBERSHIP_ID })

        expect(filters).toEqual({
          id: { $eq: MEMBERSHIP_ID },
          group_id: { $eq: GROUP_ID },
          'scope_customer.organization_id': { $in: [ORG_A] },
        })
      })

      it('does not restrict an unrestricted caller or a list naming a customer', async () => {
        const em = createFakeEm()

        await expect(buildFilters(scopedCtx(em, null))).resolves.toEqual({})
        await expect(buildFilters(scopedCtx(em, [ORG_A]), { customerId: CUSTOMER_ID })).resolves.toEqual({
          customer_id: { $eq: CUSTOMER_ID },
        })
        expect(em.execute).not.toHaveBeenCalled()
      })

      it('lists nothing for a caller with no visible organization', async () => {
        const em = createFakeEm()

        const filters = await buildFilters(scopedCtx(em, []), { id: MEMBERSHIP_ID })

        expect(filters).toEqual({ id: { $eq: '00000000-0000-0000-0000-000000000000' } })
        expect(em.execute).not.toHaveBeenCalled()
      })

      it('lists nothing when the customers table does not exist', async () => {
        const em = createFakeEm({ customerTablePresent: false })

        const filters = await buildFilters(scopedCtx(em, [ORG_A]))

        expect(filters).toEqual({ id: { $eq: '00000000-0000-0000-0000-000000000000' } })
      })
    })
  })
  it('maps a concurrent duplicate membership to a conflict', async () => {
    const error = Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'customer_group_memberships_active_unique' })
    const em = createFakeEm({ membership: makeMembership(), flushError: error })
    await expect(updateCustomerGroupMembership.execute({ id: MEMBERSHIP_ID, notes: 'Updated' }, createCtx(em)))
      .rejects.toMatchObject({ status: 409 })
    expect(toMembershipUniqueConflict(new Error('other'), (key) => key)).toMatchObject({ message: 'other' })
  })

  describe('validity window on update', () => {
    it('rejects a validUntil earlier than the stored validFrom', async () => {
      const em = createFakeEm({ membership: makeMembership({ validFrom: new Date('2026-06-01T00:00:00.000Z') }) })

      await expect(
        updateCustomerGroupMembership.execute({ id: MEMBERSHIP_ID, validUntil: '2026-01-01T00:00:00.000Z' }, createCtx(em)),
      ).rejects.toMatchObject({ status: 400, body: { error: 'Valid until must be on or after valid from.' } })
    })

    it('rejects a validFrom later than the stored validUntil', async () => {
      const em = createFakeEm({ membership: makeMembership({ validUntil: new Date('2026-01-01T00:00:00.000Z') }) })

      await expect(
        updateCustomerGroupMembership.execute({ id: MEMBERSHIP_ID, validFrom: '2026-06-01T00:00:00.000Z' }, createCtx(em)),
      ).rejects.toMatchObject({ status: 400 })
    })

    it('accepts clearing the stored bound or a window that stays ordered', async () => {
      const em = createFakeEm({ membership: makeMembership({ validFrom: new Date('2026-06-01T00:00:00.000Z') }) })

      await expect(
        updateCustomerGroupMembership.execute(
          { id: MEMBERSHIP_ID, validFrom: null, validUntil: '2026-01-01T00:00:00.000Z' },
          createCtx(em),
        ),
      ).resolves.toMatchObject({ id: MEMBERSHIP_ID })
      await expect(
        updateCustomerGroupMembership.execute({ id: MEMBERSHIP_ID, validUntil: '2026-07-01T00:00:00.000Z' }, createCtx(em)),
      ).resolves.toMatchObject({ id: MEMBERSHIP_ID })
    })
  })

  describe('server-owned fields and customer scope', () => {
    const ORG_A = '99999999-9999-4999-8999-999999999999'

    it('still runs the scope check on create when the body carries an invalid assignedByUserId', async () => {
      const em = createFakeEm({ visibleCustomerIds: [] })
      const ctx = { ...createCtx(em), organizationIds: [ORG_A] } as unknown as CrudCtx

      await expect(
        createCustomerGroupMembership.execute({ groupId: GROUP_ID, customerId: CUSTOMER_ID, assignedByUserId: 'not-a-uuid' }, ctx),
      ).rejects.toMatchObject({ status: 400 })
      expect(em.execute).toHaveBeenCalled()
    })

    it('still runs the scope check on update when the body carries an invalid assignedByUserId', async () => {
      const em = createFakeEm({ membership: makeMembership(), visibleCustomerIds: [] })
      const ctx = { ...createCtx(em), organizationIds: [ORG_A] } as unknown as CrudCtx

      await expect(
        updateCustomerGroupMembership.execute({ id: MEMBERSHIP_ID, notes: 'x', assignedByUserId: 'not-a-uuid' }, ctx),
      ).rejects.toMatchObject({ status: 404 })
    })

    it('checks an existing membership against its customer including soft-deleted customer rows', async () => {
      const em = createFakeEm({ membership: makeMembership() })

      await deleteCustomerGroupMembership.execute({ id: MEMBERSHIP_ID }, createCtx(em))

      const [sql] = customerQueryCalls(em)[0]
      expect(sql).not.toContain('deleted_at')
    })
  })

  describe('membershipUpdateEvents', () => {
    const at = new Date('2026-06-01T00:00:00.000Z')
    const target = { id: MEMBERSHIP_ID, tenantId: TENANT_ID, organizationId: null, groupId: GROUP_ID, customerId: CUSTOMER_ID }

    it('emits membership.removed when an update ends a valid membership', () => {
      const events = membershipUpdateEvents(
        { groupId: GROUP_ID, customerId: CUSTOMER_ID, validAtUpdate: true },
        { ...target, validFrom: null, validUntil: new Date('2026-05-01T00:00:00.000Z') },
        at,
      )

      expect(events.map((event) => event.eventId)).toEqual(['customer_groups.membership.removed'])
    })

    it('emits nothing for an edit that keeps a valid membership valid', () => {
      const events = membershipUpdateEvents(
        { groupId: GROUP_ID, customerId: CUSTOMER_ID, validAtUpdate: true },
        { ...target, validFrom: null, validUntil: null },
        at,
      )

      expect(events).toEqual([])
    })
  })
})

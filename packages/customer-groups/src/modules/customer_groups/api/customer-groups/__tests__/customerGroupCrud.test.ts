jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn((opts: unknown) => ({ opts })),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))
const emitMock = jest.fn(async (..._args: unknown[]) => {})
const invalidateCrudCacheMock = jest.fn(async (..._args: unknown[]) => {})
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/cache'),
  invalidateCrudCache: (...args: unknown[]) => invalidateCrudCacheMock(...args),
}))
jest.mock('../../../events', () => ({
  ...jest.requireActual('../../../events'),
  emitCustomerGroupsEvent: (...args: unknown[]) => emitMock(...args),
}))

import type { CrudCtx, CrudFactoryOptions } from '@open-mercato/shared/lib/crud/factory'
import { customerGroupCrud } from '../crud'
import { createCustomerGroup, deleteCustomerGroup, updateCustomerGroup, findParentAssignmentIssue, toCustomerGroupUniqueConflict, type CustomerGroupNode } from '../../../commands/groups'
import { CustomerGroup, CustomerGroupMembership, CustomerGroupTerms } from '../../../data/entities'
import { eventsConfig } from '../../../events'

type RawInput = Record<string, unknown>
type GroupCrudOptions = CrudFactoryOptions<RawInput, RawInput, Record<string, unknown>>

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const GROUP_ID = '22222222-2222-4222-8222-222222222222'
const PARENT_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_ID = '44444444-4444-4444-8444-444444444444'

const opts = (customerGroupCrud as unknown as { opts: GroupCrudOptions }).opts

function makeGroup(overrides: Partial<CustomerGroup> = {}): CustomerGroup {
  return {
    id: GROUP_ID,
    organizationId: null,
    tenantId: TENANT_ID,
    code: 'retail',
    name: 'Retail',
    description: null,
    kind: 'b2c',
    parentId: null,
    priority: 10,
    isDefault: false,
    isActive: true,
    metadata: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  } as CustomerGroup
}

const validCreateInput = { code: 'wholesale', name: 'Wholesale', kind: 'b2b', priority: 20 }

function makeContext(groups: CustomerGroup[], memberships: CustomerGroupMembership[] = [], terms: CustomerGroupTerms[] = []) {
  const markOrmEntityChange = jest.fn()
  const find = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
    const records = entity === CustomerGroup ? groups : entity === CustomerGroupMembership ? memberships : terms
    return records.filter((row) => Object.entries(where).every(([key, expected]) => {
      const actual = (row as unknown as Record<string, unknown>)[key]
      if (expected instanceof Date) return actual instanceof Date && expected.getTime() === actual.getTime()
      if (expected && typeof expected === 'object' && '$ne' in expected) return actual !== expected.$ne
      return (actual ?? null) === expected
    }))
  })
  const em = {
    execute: jest.fn(),
    getConnection: () => ({ execute: jest.fn(async (sql: string) => sql.includes('to_regclass') ? [{ present: true }] : [{ total: '1' }]) }),
    getTransactionContext: () => undefined,
    find,
    findOne: jest.fn(async (entity, where) => (await find(entity, where))[0] ?? null),
    count: jest.fn(async (entity, where) => (await find(entity, where)).length),
    create: jest.fn((_entity, values) => makeGroup({ ...values, id: GROUP_ID })),
    persist: jest.fn((row: CustomerGroup) => groups.push(row)),
    flush: jest.fn(async () => {}),
    assign: Object.assign,
    fork: () => em,
  }
  const ctx = {
    container: { resolve: (name: string) => name === 'em' ? em : name === 'dataEngine' ? { markOrmEntityChange } : undefined },
    auth: { tenantId: TENANT_ID, sub: 'user-1', orgId: null },
    organizationScope: null,
    selectedOrganizationId: null,
    organizationIds: null,
  } as unknown as CrudCtx
  return { em, ctx, markOrmEntityChange }
}

beforeEach(() => jest.clearAllMocks())

describe('customer group command routing', () => {
  it('uses the command handlers and retains the established lifecycle event ids', () => {
    expect(opts.actions).toMatchObject({
      create: { commandId: createCustomerGroup.id }, update: { commandId: updateCustomerGroup.id }, delete: { commandId: deleteCustomerGroup.id },
    })
    expect(opts.events).toMatchObject({ module: 'customer_groups', entity: 'group' })
    expect(eventsConfig.events.map((event) => event.id)).toEqual(expect.arrayContaining([
      'customer_groups.group.created', 'customer_groups.group.updated', 'customer_groups.group.deleted',
    ]))
  })

  it('audits creating a default and undoes both the new group and the default swap', async () => {
    const previous = makeGroup({ id: OTHER_ID, isDefault: true })
    const { ctx } = makeContext([previous])
    const input = { ...validCreateInput, isDefault: true }
    const result = await createCustomerGroup.execute(input, ctx)
    expect(result).toMatchObject({ id: GROUP_ID, isDefault: true })
    expect(previous.isDefault).toBe(false)
    const log = await createCustomerGroup.buildLog!({ input, ctx, result, snapshots: {} })
    await createCustomerGroup.undo!({ input, ctx, logEntry: { commandPayload: log?.payload } })
    expect(previous.isDefault).toBe(true)
    expect(emitMock.mock.calls.map(([id]) => id)).toEqual([
      'customer_groups.group.created', 'customer_groups.group.updated',
      'customer_groups.group.deleted', 'customer_groups.group.updated',
    ])
  })

  it('rejects duplicate code and priority before clearing the default', async () => {
    const previous = makeGroup({ id: OTHER_ID, isDefault: true })
    const { ctx, em } = makeContext([previous])
    await expect(createCustomerGroup.execute({ ...validCreateInput, code: previous.code, isDefault: true }, ctx)).rejects.toMatchObject({ status: 409 })
    await expect(createCustomerGroup.execute({ ...validCreateInput, priority: previous.priority, isDefault: true }, ctx)).rejects.toMatchObject({ status: 409 })
    expect(previous.isDefault).toBe(true)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('audits and undoes an update without changing immutable scope fields', async () => {
    const group = makeGroup()
    const { ctx, markOrmEntityChange } = makeContext([group])
    const input = { id: GROUP_ID, name: 'Updated', tenantId: OTHER_ID, organizationId: OTHER_ID }
    const result = await updateCustomerGroup.execute(input, ctx)
    expect(group).toMatchObject({ name: 'Updated', tenantId: TENANT_ID, organizationId: null })
    const log = await updateCustomerGroup.buildLog!({ input, ctx, result, snapshots: {} })
    await updateCustomerGroup.undo!({ input, ctx, logEntry: { commandPayload: log?.payload } })
    expect(group.name).toBe('Retail')
    expect(markOrmEntityChange).toHaveBeenCalledTimes(2)
  })

  it('rejects a stale update and does not publish effects', async () => {
    const group = makeGroup()
    const { ctx, em } = makeContext([group])
    const request = new Request('http://localhost', { headers: { 'x-om-ext-optimistic-lock-expected-updated-at': '2025-01-01T00:00:00.000Z' } })
    await expect(updateCustomerGroup.execute({ id: GROUP_ID, name: 'Updated' }, { ...ctx, request })).rejects.toMatchObject({ status: 409 })
    expect(em.flush).not.toHaveBeenCalled()
    expect(emitMock).not.toHaveBeenCalled()
  })

  it('audits and undoes the delete cascade while leaving previously deleted rows alone', async () => {
    const group = makeGroup()
    const membership = { id: PARENT_ID, groupId: GROUP_ID, tenantId: TENANT_ID, customerId: OTHER_ID, deletedAt: null } as CustomerGroupMembership
    const oldMembership = { ...membership, id: OTHER_ID, deletedAt: new Date('2025-12-01T00:00:00.000Z') }
    const terms = { id: OTHER_ID, groupId: GROUP_ID, tenantId: TENANT_ID, deletedAt: null } as CustomerGroupTerms
    const { ctx, markOrmEntityChange, em } = makeContext([group], [membership, oldMembership], [terms])
    const input = { id: GROUP_ID }
    const result = await deleteCustomerGroup.execute(input, ctx)
    expect(group.deletedAt).toBeInstanceOf(Date)
    expect(membership.deletedAt).toEqual(group.deletedAt)
    expect(terms.deletedAt).toEqual(group.deletedAt)
    const log = await deleteCustomerGroup.buildLog!({ input, ctx, result, snapshots: {} })
    em.getConnection = () => ({ execute: jest.fn(async (sql: string) => sql.includes('to_regclass') ? [{ present: true }] : [{ organization_id: null }] as never) })
    await deleteCustomerGroup.undo!({ input, ctx, logEntry: { commandPayload: log?.payload } })
    expect([group.deletedAt, membership.deletedAt, terms.deletedAt]).toEqual([null, null, null])
    expect(oldMembership.deletedAt).toEqual(new Date('2025-12-01T00:00:00.000Z'))
    expect(markOrmEntityChange.mock.calls.map(([mark]) => mark.action)).toEqual(['deleted', 'deleted', 'deleted', 'created', 'created', 'created'])
  })

  it('rejects a cascade when some customers are outside the allowed organizations', async () => {
    const { ctx, em } = makeContext([makeGroup()])
    await expect(deleteCustomerGroup.execute({ id: GROUP_ID }, { ...ctx, organizationIds: [OTHER_ID] })).rejects.toMatchObject({ status: 409 })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects updating a group with members outside the allowed organizations (409)', async () => {
    const group = makeGroup()
    const { ctx, em } = makeContext([group])
    await expect(
      updateCustomerGroup.execute({ id: GROUP_ID, name: 'Hijacked' }, { ...ctx, organizationIds: [OTHER_ID] }),
    ).rejects.toMatchObject({ status: 409 })
    expect(group.name).toBe('Retail')
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('requires all-organizations access for default group and priority changes on create, update, and delete', async () => {
    const defaultGroup = makeGroup({ id: OTHER_ID, code: 'default-grp', isDefault: true, priority: 5 })
    const ownGroup = makeGroup({ id: GROUP_ID, code: 'own-grp', isDefault: false, priority: 10 })
    const { ctx, em } = makeContext([defaultGroup, ownGroup])
    // Zero out-of-scope members so only the all-org guards apply.
    em.getConnection = () => ({
      execute: jest.fn(async (sql: string) => (sql.includes('to_regclass') ? [{ present: true }] : [{ total: '0' }])),
    })
    const restrictedCtx = {
      ...ctx,
      organizationScope: { selectedId: OTHER_ID, filterIds: [OTHER_ID], allowedIds: [OTHER_ID], tenantId: TENANT_ID },
      organizationIds: [OTHER_ID],
    }

    // Create default group -> 403; create non-default group -> allowed.
    await expect(
      createCustomerGroup.execute({ ...validCreateInput, isDefault: true }, restrictedCtx),
    ).rejects.toMatchObject({ status: 403 })
    await expect(
      createCustomerGroup.execute({ ...validCreateInput, code: 'org-b-only', priority: 30, isDefault: false }, restrictedCtx),
    ).resolves.toMatchObject({ isDefault: false })

    // Update: changing priority or isDefault, or editing the default group -> 403.
    await expect(
      updateCustomerGroup.execute({ id: GROUP_ID, priority: 99 }, restrictedCtx),
    ).rejects.toMatchObject({ status: 403 })
    await expect(
      updateCustomerGroup.execute({ id: GROUP_ID, isDefault: true }, restrictedCtx),
    ).rejects.toMatchObject({ status: 403 })
    await expect(
      updateCustomerGroup.execute({ id: OTHER_ID, name: 'Renamed default' }, restrictedCtx),
    ).rejects.toMatchObject({ status: 403 })
    // Delete default group -> 403.
    await expect(
      deleteCustomerGroup.execute({ id: OTHER_ID }, restrictedCtx),
    ).rejects.toMatchObject({ status: 403 })

    // Update non-default group without changing priority/isDefault -> allowed even when form sends unchanged priority/isDefault.
    await expect(
      updateCustomerGroup.execute({ id: GROUP_ID, name: 'Renamed own', priority: 10, isDefault: false }, restrictedCtx),
    ).resolves.toMatchObject({ id: GROUP_ID })
    expect(ownGroup.name).toBe('Renamed own')

    // Unrestricted admin (allowedIds: null) working with a selected org can still change priority & default.
    const unrestrictedCtx = {
      ...ctx,
      organizationScope: { selectedId: OTHER_ID, filterIds: [OTHER_ID], allowedIds: null, tenantId: TENANT_ID },
      organizationIds: [OTHER_ID],
    }
    await expect(
      updateCustomerGroup.execute({ id: GROUP_ID, priority: 50, isDefault: true }, unrestrictedCtx),
    ).resolves.toMatchObject({ id: GROUP_ID, isDefault: true })
  })

  it('rejects undoing a group update after an out-of-scope member joined the group', async () => {
    const group = makeGroup()
    const { ctx, em } = makeContext([group])
    em.getConnection = () => ({
      execute: jest.fn(async (sql: string) => (sql.includes('to_regclass') ? [{ present: true }] : [{ total: '0' }])),
    })
    const restrictedCtx = { ...ctx, organizationIds: [OTHER_ID] }
    const input = { id: GROUP_ID, name: 'Updated' }
    const result = await updateCustomerGroup.execute(input, restrictedCtx)
    const log = await updateCustomerGroup.buildLog!({ input, ctx: restrictedCtx, result, snapshots: {} })

    em.getConnection = () => ({
      execute: jest.fn(async (sql: string) => (sql.includes('to_regclass') ? [{ present: true }] : [{ total: '1' }])),
    })
    await expect(
      updateCustomerGroup.undo!({ input, ctx: restrictedCtx, logEntry: { commandPayload: log?.payload } }),
    ).rejects.toMatchObject({ status: 409 })
  })

  it('rejects undoing a group delete when a live descendant later holds an out-of-scope member', async () => {
    const parent = makeGroup({ id: PARENT_ID, code: 'parent', priority: 10 })
    const { ctx, em } = makeContext([parent])
    em.getConnection = () => ({
      execute: jest.fn(async (sql: string) => (sql.includes('to_regclass') ? [{ present: true }] : [{ total: '0' }])),
    })
    const restrictedCtx = { ...ctx, organizationIds: [OTHER_ID] }
    const input = { id: PARENT_ID }
    const result = await deleteCustomerGroup.execute(input, restrictedCtx)
    const log = await deleteCustomerGroup.buildLog!({ input, ctx: restrictedCtx, result, snapshots: {} })

    em.getConnection = () => ({
      execute: jest.fn(async (sql: string) => (sql.includes('to_regclass') ? [{ present: true }] : [{ total: '1' }])),
    })
    await expect(
      deleteCustomerGroup.undo!({ input, ctx: restrictedCtx, logEntry: { commandPayload: log?.payload } }),
    ).rejects.toMatchObject({ status: 409 })
    expect(parent.deletedAt).toBeInstanceOf(Date)
  })

  it('rejects undoing a delete when the restored group parent was deleted in the meantime', async () => {
    const parent = makeGroup({ id: PARENT_ID, code: 'parent', priority: 10 })
    const child = makeGroup({ id: GROUP_ID, code: 'child', priority: 20, parentId: PARENT_ID })
    const { ctx } = makeContext([parent, child])
    const input = { id: GROUP_ID }
    const result = await deleteCustomerGroup.execute(input, ctx)
    const log = await deleteCustomerGroup.buildLog!({ input, ctx, result, snapshots: {} })
    parent.deletedAt = new Date()
    await expect(deleteCustomerGroup.undo!({ input, ctx, logEntry: { commandPayload: log?.payload } }))
      .rejects.toMatchObject({ status: 400 })
  })
})

const DEFAULT_UNIQUE_VIOLATION = Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'customer_groups_tenant_default_unique' })

describe('toCustomerGroupUniqueConflict', () => {
  const translate = (_key: string, fallback?: string) => fallback ?? _key

  it('maps the default-group index to the default conflict and leaves other errors alone', () => {
    expect(toCustomerGroupUniqueConflict(DEFAULT_UNIQUE_VIOLATION, translate)).toMatchObject({ status: 409 })
    const other = new Error('boom')
    expect(toCustomerGroupUniqueConflict(other, translate)).toBe(other)
  })
})

describe('findParentAssignmentIssue', () => {
  const chain = (length: number): CustomerGroupNode[] =>
    Array.from({ length }, (_, index) => ({ id: `g${index}`, parentId: index === 0 ? null : `g${index - 1}` }))

  it('accepts a live parent within the depth cap', () => {
    expect(findParentAssignmentIssue(chain(4), null, 'g3')).toBeNull()
  })

  it('rejects a parent that would put a new group past depth 5', () => {
    expect(findParentAssignmentIssue(chain(5), null, 'g4')).toBe('tooDeep')
  })

  it('counts the moved group subtree against the cap', () => {
    const groups: CustomerGroupNode[] = [
      ...chain(3),
      { id: 'moved', parentId: null },
      { id: 'child', parentId: 'moved' },
      { id: 'grandchild', parentId: 'child' },
    ]
    expect(findParentAssignmentIssue(groups, 'moved', 'g1')).toBeNull()
    expect(findParentAssignmentIssue(groups, 'moved', 'g2')).toBe('tooDeep')
  })

  it('rejects a missing parent, the group itself, and a descendant', () => {
    const groups: CustomerGroupNode[] = [
      { id: 'a', parentId: null },
      { id: 'b', parentId: 'a' },
    ]
    expect(findParentAssignmentIssue(groups, 'a', 'missing')).toBe('notFound')
    expect(findParentAssignmentIssue(groups, 'a', 'a')).toBe('self')
    expect(findParentAssignmentIssue(groups, 'a', 'b')).toBe('cycle')
  })

  it('does not count a soft-deleted ancestor toward the depth cap', () => {
    const fourLiveLevels = (rootParentId: string | null): CustomerGroupNode[] => [
      { id: 'g1', parentId: rootParentId },
      { id: 'g2', parentId: 'g1' },
      { id: 'g3', parentId: 'g2' },
      { id: 'g4', parentId: 'g3' },
    ]
    expect(findParentAssignmentIssue(fourLiveLevels('deleted-root'), null, 'g4')).toBeNull()
    expect(findParentAssignmentIssue([{ id: 'g0', parentId: null }, ...fourLiveLevels('g0')], null, 'g4')).toBe('tooDeep')
  })

  it('still detects a cycle through live groups when the chain also reaches a deleted ancestor', () => {
    const groups: CustomerGroupNode[] = [
      { id: 'a', parentId: 'deleted-root' },
      { id: 'b', parentId: 'a' },
    ]
    expect(findParentAssignmentIssue(groups, 'a', 'b')).toBe('cycle')
  })

  it('terminates on an already-corrupt cyclic graph', () => {
    const groups: CustomerGroupNode[] = [
      { id: 'x', parentId: 'y' },
      { id: 'y', parentId: 'x' },
    ]
    expect(findParentAssignmentIssue(groups, null, 'x')).toBe('cycle')
  })
})

const resolveListProjectAccessMock = jest.fn()
jest.mock('@open-mercato/core/modules/staff/lib/time-tracking/listProjectAccess', () => ({
  resolveListProjectAccess: (...args: unknown[]) => resolveListProjectAccessMock(...args),
}))

import type { SyncQueryEventPayload } from '@open-mercato/shared/lib/query/sync-query-event-types'
import handle, { metadata } from '@open-mercato/core/modules/staff/subscribers/time-entry-row-scope'
import {
  TIME_ENTRY_NO_ROW_ID,
  buildTimeEntryRowScopeFilters,
  mergeTimeEntryRowScope,
} from '@open-mercato/core/modules/staff/lib/timesheets/timeEntryRowScope'
import { translateFlatList } from '../lib/query-translator'
import type { Dataset } from '@open-mercato/shared/modules/reports/dsl'

const ctx = { resolve: jest.fn() as never }
function ctxWithManageAll(granted: boolean) {
  const userHasAllFeatures = jest.fn().mockResolvedValue(granted)
  return {
    resolve: ((name: string) => (name === 'rbacService' ? { userHasAllFeatures } : undefined)) as never,
    userHasAllFeatures,
  }
}

function payload(filters: SyncQueryEventPayload['query']['filters'], userId: string | null = 'u1'): SyncQueryEventPayload {
  return {
    eventId: 'staff.staff_time_entry.querying',
    entity: 'staff.staff_time_entry',
    timing: 'before',
    engine: 'hybrid',
    query: { filters, tenantId: 't1', organizationId: 'o1' },
    userId: userId ?? undefined,
    organizationId: 'o1',
    tenantId: 't1',
    em: {} as never,
  }
}

describe('SEC-02: staff time entries carry the staff row scope into every reports read', () => {
  beforeEach(() => resolveListProjectAccessMock.mockReset())

  test('the subscriber listens to the query event reports emit for the dataset entity', () => {
    expect(metadata).toMatchObject({ event: 'staff.staff_time_entry.querying', sync: true })
  })

  test('a non-manager sees entries of own projects plus own project-less entries', async () => {
    resolveListProjectAccessMock.mockResolvedValue({ canManageAll: false, projectIds: ['p1', 'p2'], staffMemberId: 'm1' })
    const result = await handle(payload([{ field: 'is_billable', op: 'eq', value: true }]), ctx)
    expect(result).toEqual({
      modifiedQuery: {
        filters: [
          { field: 'is_billable', op: 'eq', value: true },
          { field: 'time_project_id', op: 'in', value: ['p1', 'p2'], orGroup: 'staff_time_entry_scope_projects' },
          { field: 'time_project_id', op: 'exists', value: false, orGroup: 'staff_time_entry_scope_own' },
          { field: 'staff_member_id', op: 'eq', value: 'm1', orGroup: 'staff_time_entry_scope_own' },
          { field: 'staff_member_id', op: 'eq', value: 'm1' },
        ],
      },
    })
    expect(resolveListProjectAccessMock).toHaveBeenCalledWith(
      expect.objectContaining({ auth: { sub: 'u1', tenantId: 't1', orgId: 'o1' }, selectedOrganizationId: 'o1' }),
    )
  })

  test('a caller with staff.timesheets.manage_all who manages every project is not narrowed', async () => {
    resolveListProjectAccessMock.mockResolvedValue({ canManageAll: true, projectIds: [], staffMemberId: null })
    const manager = ctxWithManageAll(true)
    expect(await handle(payload([]), manager)).toBeUndefined()
    expect(manager.userHasAllFeatures).toHaveBeenCalledWith('u1', ['staff.timesheets.manage_all'], { tenantId: 't1', organizationId: 'o1' })
  })

  test('without staff.timesheets.manage_all only own entries are visible, as the staff API self-scope interceptor does', async () => {
    resolveListProjectAccessMock.mockResolvedValue({ canManageAll: true, projectIds: [], staffMemberId: 'm1' })
    expect(await handle(payload([]), ctxWithManageAll(false))).toEqual({
      modifiedQuery: { filters: [{ field: 'staff_member_id', op: 'eq', value: 'm1' }] },
    })
  })

  test('without manage_all and without a staff record no row is visible', async () => {
    resolveListProjectAccessMock.mockResolvedValue({ canManageAll: true, projectIds: [], staffMemberId: null })
    expect(await handle(payload([]), ctxWithManageAll(false))).toEqual({
      modifiedQuery: { filters: [{ field: 'staff_member_id', op: 'eq', value: TIME_ENTRY_NO_ROW_ID }] },
    })
  })

  test('an RBAC lookup failure fails closed', async () => {
    resolveListProjectAccessMock.mockResolvedValue({ canManageAll: true, projectIds: [], staffMemberId: 'm1' })
    const broken = { resolve: (() => { throw new Error('no rbac') }) as never }
    expect(await handle(payload([]), broken)).toEqual({
      modifiedQuery: { filters: [{ field: 'staff_member_id', op: 'eq', value: 'm1' }] },
    })
  })

  test('no membership and no staff record, or no user, yields no row', async () => {
    resolveListProjectAccessMock.mockResolvedValue({ canManageAll: false, projectIds: [], staffMemberId: null })
    const noRow = [
      { field: 'id', op: 'eq', value: TIME_ENTRY_NO_ROW_ID },
      { field: 'staff_member_id', op: 'eq', value: TIME_ENTRY_NO_ROW_ID },
    ]
    expect(await handle(payload([]), ctx)).toEqual({ modifiedQuery: { filters: noRow } })
    resolveListProjectAccessMock.mockClear()
    expect(await handle(payload([], null), ctx)).toEqual({ modifiedQuery: { filters: noRow } })
    expect(resolveListProjectAccessMock).not.toHaveBeenCalled()
  })

  test('object filters are wrapped in $and; array filters with OR groups are refused', () => {
    const scope = buildTimeEntryRowScopeFilters({ canManageAll: false, projectIds: ['p1'], staffMemberId: 'm1' })!
    expect(mergeTimeEntryRowScope({ is_billable: true }, scope)).toEqual({
      $and: [
        { is_billable: true },
        { $or: [{ time_project_id: { $in: ['p1'] } }, { time_project_id: { $exists: false }, staff_member_id: { $eq: 'm1' } }] },
      ],
    })
    expect(mergeTimeEntryRowScope([{ field: 'a', op: 'eq', value: 1, orGroup: 'x' } as never], scope)).toBeNull()
  })

  test('flat lists hand the DI resolver to query subscribers', () => {
    const dataset = { id: 'staff.time_entries', entityType: 'staff:staff_time_entry', fields: [{ key: 'id', kind: 'id' }] } as unknown as Dataset
    const resolve = jest.fn()
    const opts = translateFlatList({ type: 'flat_list', fields: ['id'], filters: [], sort: [] } as never, dataset, {
      tenantId: 't1',
      organizationId: 'o1',
      rbac: { userId: 'u1', userFeatures: [], resolve: resolve as never },
    })
    expect(opts.extensions?.resolve).toBe(resolve)
  })
})

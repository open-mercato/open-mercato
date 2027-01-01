/** @jest-environment node */
import type { AwilixContainer } from 'awilix'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn(() => false)
const mockExecute = jest.fn()
const mockRunRouteMutationGuards = jest.fn()
const mockRunAfterSuccess = jest.fn()
const mockRunStaffMutationGuards = jest.fn()
const mockRunStaffMutationGuardAfterSuccess = jest.fn()
const mockGetGrantedFeatures = jest.fn()
const mockUserHasAllFeatures = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockGetOwnStaffMemberIds = jest.fn()
const mockResolveProjectAccess = jest.fn()

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '11111111-1111-4111-8111-1111111111ff'
const ORG_A = '22222222-2222-4222-8222-22222222222a'
const ORG_B = '22222222-2222-4222-8222-22222222222b'
const ORG_C = '22222222-2222-4222-8222-22222222222c'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const STAFF_MEMBER_B = '44444444-4444-4444-8444-44444444444b'
const PROJECT_B = '55555555-5555-4555-8555-55555555555b'
const TASK_B = '66666666-6666-4666-8666-66666666666b'
const STATUS_B = '66666666-6666-4666-8666-6666666666bb'
const ENTRY_B = '77777777-7777-4777-8777-77777777777b'
const IMPOSSIBLE_ID = '00000000-0000-0000-0000-000000000000'

const mockEm = {
  fork: jest.fn(() => mockEm),
  find: jest.fn(async () => []),
  findOne: jest.fn(async () => null),
  findAndCount: jest.fn(async () => [[], 0]),
  create: jest.fn((_cls: unknown, data: Record<string, unknown>) => ({
    id: '88888888-8888-4888-8888-888888888888',
    createdAt: new Date('2026-07-01T00:00:00.000Z'),
    ...data,
  })),
  flush: jest.fn(async () => undefined),
  transactional: jest.fn(async (fn: (trx: typeof mockEm) => Promise<unknown>) => fn(mockEm)),
  getConnection: jest.fn(() => ({ execute: jest.fn(async () => []) })),
  getKysely: jest.fn(() => ({})),
}

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'commandBus') return { execute: mockExecute }
    if (token === 'em') return mockEm
    if (token === 'rbacService') {
      return {
        getGrantedFeatures: mockGetGrantedFeatures,
        userHasAllFeatures: mockUserHasAllFeatures,
      }
    }
    return undefined
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((req: Request) => mockGetAuthFromRequest(req)),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn((args: unknown) => mockResolveOrganizationScopeForRequest(args)),
  isSelectionRejectedByFeatureScope: jest.fn((scope: unknown) => mockIsSelectionRejectedByFeatureScope(scope)),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
    t: (key: string, fallback?: string) => fallback ?? key,
  })),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn((args: unknown) => mockRunRouteMutationGuards(args)),
}))

jest.mock('@open-mercato/core/modules/staff/api/guards', () => ({
  STAFF_TIME_TRACKING_RESOURCE_KINDS: {
    timeEntry: 'staff.timesheets.time_entry',
    timeEntrySegment: 'staff.timesheets.time_entry_segment',
    timeProject: 'staff.timesheets.time_project',
    timeTask: 'staff.timesheets.time_task',
    timeTaskComment: 'staff.timesheets.time_task_comment',
  },
  runStaffMutationGuards: jest.fn((...args: unknown[]) => mockRunStaffMutationGuards(...args)),
  runStaffMutationGuardAfterSuccess: jest.fn((...args: unknown[]) => mockRunStaffMutationGuardAfterSuccess(...args)),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn((...args: unknown[]) => mockFindOneWithDecryption(...args)),
  findWithDecryption: jest.fn((...args: unknown[]) => mockFindWithDecryption(...args)),
}))

jest.mock('../lib/staffMemberResolver', () => ({
  getOwnStaffMemberIds: jest.fn((...args: unknown[]) => mockGetOwnStaffMemberIds(...args)),
}))

jest.mock('../lib/time-tracking/access', () => {
  const actual = jest.requireActual('../lib/time-tracking/access')
  return {
    ...actual,
    resolveProjectAccess: jest.fn((...args: unknown[]) => mockResolveProjectAccess(...args)),
  }
})

import {
  assertExplicitBodyScopeMatches,
  resolveAuthorizedCrudCtxScope,
  resolveAuthorizedSingleOrgScope,
  throwIfSelectionRejected,
} from '../lib/timesheetsAuthorizedOrgScope'
import * as taskCommentsRoute from '../api/timesheets/tasks/[id]/comments/route'
import * as taskStatusRoute from '../api/timesheets/tasks/[id]/status/route'
import * as startTimerRoute from '../api/timesheets/time-entries/start-timer/route'
import * as copyDayRoute from '../api/timesheets/time-entries/copy-day/route'
import * as duplicateEntryRoute from '../api/timesheets/time-entries/[id]/duplicate/route'
import * as entrySegmentsRoute from '../api/timesheets/time-entries/[id]/segments/route'
import * as timerStartRoute from '../api/timesheets/time-entries/[id]/timer-start/route'
import * as timerStopRoute from '../api/timesheets/time-entries/[id]/timer-stop/route'
import * as changeCurrencyRoute from '../api/timesheets/time-projects/[id]/change-currency/route'
import { buildTaskListFilters } from '../api/timesheets/tasks/route'
import { buildScopedTimeEntryListFilters, attachTimeEntryTotals } from '../api/timesheets/time-entries/route'
import { buildReportListFilters } from '../api/timesheets/reports/route'
import { GET as getTimeProjects } from '../api/timesheets/time-projects/route'
import { GET as getProjectEmployees } from '../api/timesheets/time-projects/[id]/employees/route'

const translate = (_key: string, fallback?: string) => fallback ?? _key

function jsonRequest(
  url: string,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Request {
  return new Request(url, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

describe('timesheetsAuthorizedOrgScope helper', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
  })

  it('rejects missing auth with 401', async () => {
    await expect(
      resolveAuthorizedSingleOrgScope({
        scope: { tenantId: TENANT_ID, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] },
        auth: null,
        translate,
      }),
    ).rejects.toMatchObject({ status: 401 })
  })

  it('rejects selectionRejected on GET with 422 and expires om_selected_org cookie', () => {
    const scope: OrganizationScope = {
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      selectionRejected: true,
    }
    try {
      throwIfSelectionRejected(scope, new Request('http://localhost/test', { method: 'GET' }), translate)
      fail('expected throw')
    } catch (err) {
      expect(isCrudHttpError(err)).toBe(true)
      if (!isCrudHttpError(err)) return
      expect(err.status).toBe(422)
      expect(err.body).toMatchObject({ code: 'organization_selection_invalid' })
      expect((err.headers as Record<string, string>)?.['set-cookie']).toContain('om_selected_org=;')
      expect((err.headers as Record<string, string>)?.['set-cookie']).toContain('Max-Age=0')
    }
  })

  it('rejects selectionRejected on POST with 422 without clearing om_selected_org cookie', () => {
    const scope: OrganizationScope = {
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      selectionRejected: true,
    }
    try {
      throwIfSelectionRejected(scope, new Request('http://localhost/test', { method: 'POST' }), translate)
      fail('expected throw')
    } catch (err) {
      expect(isCrudHttpError(err)).toBe(true)
      if (!isCrudHttpError(err)) return
      expect(err.status).toBe(422)
      expect(err.body).toMatchObject({ code: 'organization_selection_invalid' })
      expect(err.headers).toBeUndefined()
    }
  })

  it('rejects feature-rejected selection with 403 instead of 422', () => {
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(true)
    const scope: OrganizationScope = {
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_B],
      selectionRejected: true,
    }
    expect(() => throwIfSelectionRejected(scope, new Request('http://localhost/test'), translate)).toThrow(
      expect.objectContaining({ status: 403 }),
    )
  })

  it('never falls back to home auth.orgId when selectedId is null for non-superadmin', async () => {
    await expect(
      resolveAuthorizedSingleOrgScope({
        scope: { tenantId: TENANT_ID, selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B] },
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A },
        request: new Request('http://localhost/test', { method: 'POST' }),
        translate,
      }),
    ).rejects.toMatchObject({
      status: 400,
      body: { code: 'organization_scope_required' },
    })
  })

  it('rejects explicit __all__ cookie with 400 organization_scope_required even for superadmin', async () => {
    await expect(
      resolveAuthorizedSingleOrgScope({
        container: mockContainer as unknown as AwilixContainer,
        scope: { tenantId: TENANT_ID, selectedId: null, filterIds: null, allowedIds: null },
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A, isSuperAdmin: true },
        request: new Request('http://localhost/test', {
          method: 'POST',
          headers: { cookie: 'om_selected_org=__all__' },
        }),
        translate,
      }),
    ).rejects.toMatchObject({
      status: 400,
      body: { code: 'organization_scope_required' },
    })
  })

  it('rejects explicitly empty organization scope with 403', async () => {
    await expect(
      resolveAuthorizedSingleOrgScope({
        scope: { tenantId: TENANT_ID, selectedId: null, filterIds: [], allowedIds: [] },
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A },
        request: new Request('http://localhost/test', { method: 'POST' }),
        translate,
      }),
    ).rejects.toMatchObject({ status: 403 })
  })

  it('rewrites scopedAuth.orgId to the authorized selected organization (Org B) rather than home Org A', async () => {
    const resolved = await resolveAuthorizedSingleOrgScope({
      scope: { tenantId: TENANT_ID, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] },
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A },
      request: new Request('http://localhost/test', { method: 'POST' }),
      translate,
    })

    expect(resolved.organizationId).toBe(ORG_B)
    expect(resolved.scopedAuth.orgId).toBe(ORG_B)
    expect(resolved.organizationIds).toEqual([ORG_B])
  })

  it('validates explicit body organizationId and tenantId against resolved scope', () => {
    expect(() =>
      assertExplicitBodyScopeMatches({ organizationId: ORG_A }, { tenantId: TENANT_ID, organizationId: ORG_B }, translate),
    ).toThrow(expect.objectContaining({ status: 403 }))

    expect(() =>
      assertExplicitBodyScopeMatches({ organization_id: ORG_A }, { tenantId: TENANT_ID, organizationId: ORG_B }, translate),
    ).toThrow(expect.objectContaining({ status: 403 }))

    expect(() =>
      assertExplicitBodyScopeMatches({ tenantId: OTHER_TENANT_ID }, { tenantId: TENANT_ID, organizationId: ORG_B }, translate),
    ).toThrow(expect.objectContaining({ status: 403 }))

    expect(() =>
      assertExplicitBodyScopeMatches({ organizationId: 123 }, { tenantId: TENANT_ID, organizationId: ORG_B }, translate),
    ).toThrow(expect.objectContaining({ status: 400 }))

    expect(
      assertExplicitBodyScopeMatches({ organizationId: ` ${ORG_B} `, note: 'ok' }, { tenantId: TENANT_ID, organizationId: ORG_B }, translate),
    ).toEqual({ organizationId: ORG_B, note: 'ok' })
  })

  it('resolveAuthorizedCrudCtxScope fails closed on rejected/empty scopes and never falls back to raw auth.orgId', () => {
    expect(
      resolveAuthorizedCrudCtxScope({
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A },
        organizationScope: { tenantId: TENANT_ID, selectedId: null, filterIds: [], allowedIds: [] },
        selectedOrganizationId: null,
        organizationIds: [],
      }),
    ).toMatchObject({ isEmpty: true, organizationId: null, organizationIds: [] })

    expect(
      resolveAuthorizedCrudCtxScope({
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A },
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [ORG_B],
          allowedIds: [ORG_B],
          selectionRejected: true,
        },
        selectedOrganizationId: null,
        organizationIds: [ORG_B],
      }),
    ).toMatchObject({ isEmpty: true, organizationId: null, organizationIds: [] })

    // No selectedOrganizationId and no organizationScope: never falls back to auth.orgId (ORG_A).
    expect(
      resolveAuthorizedCrudCtxScope({
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A },
        organizationScope: null,
        selectedOrganizationId: null,
        organizationIds: null,
      }),
    ).toEqual({ tenantId: TENANT_ID, organizationId: null, organizationIds: null, isEmpty: false })

    // Restricted to [ORG_B, ORG_C] under All organizations: organizationId is null (not ORG_A).
    expect(
      resolveAuthorizedCrudCtxScope({
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A },
        organizationScope: { tenantId: TENANT_ID, selectedId: null, filterIds: [ORG_B, ORG_C], allowedIds: [ORG_B, ORG_C] },
        selectedOrganizationId: null,
        organizationIds: [ORG_B, ORG_C],
      }),
    ).toEqual({ tenantId: TENANT_ID, organizationId: null, organizationIds: [ORG_B, ORG_C], isEmpty: false })
  })
})

describe('custom timesheet routes fail-closed organization scope enforcement', () => {
  const routes: Array<{
    name: string
    invoke: (headers?: Record<string, string>, bodyOverrides?: Record<string, unknown>) => Promise<Response>
    method: string
    checksBodyScope: boolean
    usesCommandBus: boolean
  }> = [
    {
      name: 'GET tasks/[id]/comments',
      method: 'GET',
      checksBodyScope: false,
      usesCommandBus: false,
      invoke: (headers) =>
        taskCommentsRoute.GET(
          jsonRequest(`http://localhost/api/staff/timesheets/tasks/${TASK_B}/comments`, 'GET', undefined, headers),
        ),
    },
    {
      name: 'POST tasks/[id]/comments',
      method: 'POST',
      checksBodyScope: true,
      usesCommandBus: true,
      invoke: (headers, bodyOverrides) =>
        taskCommentsRoute.POST(
          jsonRequest(
            `http://localhost/api/staff/timesheets/tasks/${TASK_B}/comments`,
            'POST',
            { body: 'Org B comment', ...bodyOverrides },
            headers,
          ),
        ),
    },
    {
      name: 'PATCH tasks/[id]/status',
      method: 'PATCH',
      checksBodyScope: true,
      usesCommandBus: true,
      invoke: (headers, bodyOverrides) =>
        taskStatusRoute.PATCH(
          jsonRequest(
            `http://localhost/api/staff/timesheets/tasks/${TASK_B}/status`,
            'PATCH',
            { taskStatusId: STATUS_B, position: 100, ...bodyOverrides },
            headers,
          ),
        ),
    },
    {
      name: 'POST time-entries/start-timer',
      method: 'POST',
      checksBodyScope: true,
      usesCommandBus: true,
      invoke: (headers, bodyOverrides) =>
        startTimerRoute.POST(
          jsonRequest(
            'http://localhost/api/staff/timesheets/time-entries/start-timer',
            'POST',
            { staffMemberId: STAFF_MEMBER_B, timeProjectId: PROJECT_B, date: '2026-07-01', ...bodyOverrides },
            headers,
          ),
        ),
    },
    {
      name: 'POST time-entries/copy-day',
      method: 'POST',
      checksBodyScope: true,
      usesCommandBus: true,
      invoke: (headers, bodyOverrides) =>
        copyDayRoute.POST(
          jsonRequest(
            'http://localhost/api/staff/timesheets/time-entries/copy-day',
            'POST',
            { fromDate: '2026-07-01', toDate: '2026-07-02', ...bodyOverrides },
            headers,
          ),
        ),
    },
    {
      name: 'POST time-entries/[id]/duplicate',
      method: 'POST',
      checksBodyScope: true,
      usesCommandBus: true,
      invoke: (headers, bodyOverrides) =>
        duplicateEntryRoute.POST(
          jsonRequest(
            `http://localhost/api/staff/timesheets/time-entries/${ENTRY_B}/duplicate`,
            'POST',
            { date: '2026-07-03', ...bodyOverrides },
            headers,
          ),
        ),
    },
    {
      name: 'POST time-entries/[id]/segments',
      method: 'POST',
      checksBodyScope: true,
      usesCommandBus: false,
      invoke: (headers, bodyOverrides) =>
        entrySegmentsRoute.POST(
          jsonRequest(
            `http://localhost/api/staff/timesheets/time-entries/${ENTRY_B}/segments`,
            'POST',
            {
              startedAt: '2026-07-01T09:00:00.000Z',
              endedAt: '2026-07-01T10:00:00.000Z',
              segmentType: 'work',
              ...bodyOverrides,
            },
            headers,
          ),
        ),
    },
    {
      name: 'POST time-entries/[id]/timer-start',
      method: 'POST',
      checksBodyScope: false,
      usesCommandBus: true,
      invoke: (headers) =>
        timerStartRoute.POST(
          jsonRequest(`http://localhost/api/staff/timesheets/time-entries/${ENTRY_B}/timer-start`, 'POST', undefined, headers),
        ),
    },
    {
      name: 'POST time-entries/[id]/timer-stop',
      method: 'POST',
      checksBodyScope: false,
      usesCommandBus: true,
      invoke: (headers) =>
        timerStopRoute.POST(
          jsonRequest(`http://localhost/api/staff/timesheets/time-entries/${ENTRY_B}/timer-stop`, 'POST', undefined, headers),
        ),
    },
    {
      name: 'POST time-projects/[id]/change-currency',
      method: 'POST',
      checksBodyScope: true,
      usesCommandBus: true,
      invoke: (headers, bodyOverrides) =>
        changeCurrencyRoute.POST(
          jsonRequest(
            `http://localhost/api/staff/timesheets/time-projects/${PROJECT_B}/change-currency`,
            'POST',
            { currencyCode: 'EUR', acknowledged: true, ...bodyOverrides },
            headers,
          ),
        ),
    },
  ]

  beforeEach(() => {
    jest.clearAllMocks()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    // User's home org is ORG_A (unauthorized), authorized ONLY in ORG_B.
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: ORG_B,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
    })
    mockGetGrantedFeatures.mockResolvedValue([
      'staff.timesheets.tasks.view',
      'staff.timesheets.tasks.manage',
      'staff.timesheets.projects.view',
      'staff.timesheets.projects.manage',
      'staff.timesheets.manage_own',
      'staff.timesheets.manage_all',
    ])
    mockUserHasAllFeatures.mockResolvedValue(true)
    mockRunRouteMutationGuards.mockResolvedValue({ ok: true, runAfterSuccess: mockRunAfterSuccess })
    mockRunAfterSuccess.mockResolvedValue(undefined)
    mockRunStaffMutationGuards.mockResolvedValue({ ok: true, afterSuccessCallbacks: [] })
    mockRunStaffMutationGuardAfterSuccess.mockResolvedValue(undefined)
    mockResolveProjectAccess.mockResolvedValue({
      canManageAll: true,
      projectIds: [PROJECT_B],
      staffMemberId: STAFF_MEMBER_B,
    })
    mockGetOwnStaffMemberIds.mockResolvedValue([STAFF_MEMBER_B])
    mockEm.findOne.mockResolvedValue({
      id: TASK_B,
      tenantId: TENANT_ID,
      organizationId: ORG_B,
      timeProjectId: PROJECT_B,
      deletedAt: null,
    })
    mockEm.find.mockResolvedValue([])
    mockEm.findAndCount.mockResolvedValue([[], 0])
    mockFindOneWithDecryption.mockResolvedValue({
      id: ENTRY_B,
      tenantId: TENANT_ID,
      organizationId: ORG_B,
      staffMemberId: STAFF_MEMBER_B,
      timeProjectId: PROJECT_B,
      lockedReportId: null,
      deletedAt: null,
    })
    mockFindWithDecryption.mockResolvedValue([
      {
        id: ENTRY_B,
        tenantId: TENANT_ID,
        organizationId: ORG_B,
        staffMemberId: STAFF_MEMBER_B,
        date: new Date('2026-07-01T00:00:00.000Z'),
        durationMinutes: 60,
        roundedMinutes: 60,
        notes: 'Org B entry',
        timeProjectId: PROJECT_B,
        taskId: TASK_B,
        isBillable: true,
        lockedReportId: null,
        deletedAt: null,
      },
    ])
    mockExecute.mockResolvedValue({
      result: {
        commentId: '99999999-9999-4999-8999-999999999991',
        taskId: TASK_B,
        timeProjectId: PROJECT_B,
        timeEntryId: ENTRY_B,
        durationMinutes: 45,
        currencyCode: 'EUR',
        previousCurrencyCode: 'USD',
        authorUserId: USER_ID,
      },
      logEntry: null,
    })
  })

  it.each(routes)('$name rejects stale selected org with 422 (clears cookie on GET only)', async (entry) => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      selectionRejected: true,
    })

    const res = await entry.invoke()

    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: 'organization_selection_invalid' })
    const setCookie = res.headers.get('set-cookie')
    if (entry.method === 'GET') {
      expect(setCookie).toContain('om_selected_org=;')
      expect(setCookie).toContain('Max-Age=0')
    } else {
      expect(setCookie).toBeNull()
    }
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it.each(routes)('$name rejects explicit __all__ with 400 organization_scope_required', async (entry) => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
    })

    const res = await entry.invoke({ cookie: 'om_selected_org=__all__' })

    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ code: 'organization_scope_required' })
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it.each(routes)('$name rejects explicitly empty scope with 403 and never falls back to home Org A', async (entry) => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [],
      allowedIds: [],
    })

    const res = await entry.invoke()

    expect(res.status).toBe(403)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it.each(routes.filter((r) => r.checksBodyScope))(
    '$name rejects forged body organizationId pointing at home Org A with 403',
    async (entry) => {
      const res = await entry.invoke({}, { organizationId: ORG_A })

      expect(res.status).toBe(403)
      expect(mockExecute).not.toHaveBeenCalled()
    },
  )

  it.each(routes.filter((r) => r.usesCommandBus))(
    '$name passes scopedAuth with Org B and validated organizationIds into CommandRuntimeContext',
    async (entry) => {
      const res = await entry.invoke()

      expect([200, 201]).toContain(res.status)
      expect(mockExecute).toHaveBeenCalled()
      const [, payload] = mockExecute.mock.calls[0] as [
        string,
        { ctx: { auth: { orgId: string }; selectedOrganizationId: string; organizationIds: string[] } },
      ]
      expect(payload.ctx.auth.orgId).toBe(ORG_B)
      expect(payload.ctx.selectedOrganizationId).toBe(ORG_B)
      expect(payload.ctx.organizationIds).toEqual([ORG_B])
    },
  )
})

describe('CRUD list & detail denial probes fail closed without falling back to raw auth.orgId', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A,
    })
    mockResolveProjectAccess.mockResolvedValue({
      canManageAll: true,
      projectIds: [PROJECT_B],
      staffMemberId: STAFF_MEMBER_B,
    })
  })

  it('buildTaskListFilters returns impossible filter for rejected or empty organization scope', async () => {
    const rejectedCtx = {
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A },
      organizationScope: {
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        selectionRejected: true,
      },
      selectedOrganizationId: null,
      organizationIds: [],
      container: mockContainer,
    } as unknown as CrudCtx

    await expect(buildTaskListFilters({} as never, rejectedCtx)).resolves.toEqual({
      time_project_id: { $in: [IMPOSSIBLE_ID] },
    })

    // Missing selectedOrganizationId without scope must not fall back to auth.orgId (ORG_A).
    const noOrgCtx = {
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
      container: mockContainer,
    } as unknown as CrudCtx

    await expect(buildTaskListFilters({ tagIds: TASK_B } as never, noOrgCtx)).resolves.toEqual({
      time_project_id: { $in: [IMPOSSIBLE_ID] },
    })
    expect(mockEm.find).not.toHaveBeenCalled()
  })

  it('buildScopedTimeEntryListFilters and attachTimeEntryTotals never fall back to raw auth.orgId', async () => {
    const emptyCtx = {
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A },
      organizationScope: { tenantId: TENANT_ID, selectedId: null, filterIds: [], allowedIds: [] },
      selectedOrganizationId: null,
      organizationIds: [],
      query: { includeTotals: 'true' },
      container: mockContainer,
    } as unknown as CrudCtx & { query: never }

    await expect(buildScopedTimeEntryListFilters({} as never, emptyCtx)).resolves.toEqual({
      id: { $in: [IMPOSSIBLE_ID] },
    })

    const payload: Record<string, unknown> = { items: [{ id: ENTRY_B }] }
    await attachTimeEntryTotals(payload, emptyCtx)
    expect(payload.totals).toBeUndefined()
  })

  it('buildReportListFilters returns impossible filter when selectedOrganizationId is absent instead of falling back to auth.orgId', async () => {
    const ctx = {
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A },
      organizationScope: { tenantId: TENANT_ID, selectedId: null, filterIds: [ORG_B, ORG_C], allowedIds: [ORG_B, ORG_C] },
      selectedOrganizationId: null,
      organizationIds: [ORG_B, ORG_C],
      container: mockContainer,
    } as unknown as CrudCtx

    await expect(buildReportListFilters({} as never, ctx)).resolves.toEqual({
      id: { $in: [IMPOSSIBLE_ID] },
    })
  })

  it('GET time-projects?ids=... returns 422 + clears om_selected_org on stale selected org', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      selectionRejected: true,
    })

    const res = await getTimeProjects(
      new Request(`http://localhost/api/staff/timesheets/time-projects?ids=${PROJECT_B}`, { method: 'GET' }),
    )

    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(res.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0')
  })

  it('GET time-projects/[id]/employees returns 422 + clears cookie on stale org and 400 on __all__', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      selectionRejected: true,
    })

    const staleRes = await getProjectEmployees(
      new Request(`http://localhost/api/staff/timesheets/time-projects/${PROJECT_B}/employees`, { method: 'GET' }),
    )
    expect(staleRes.status).toBe(422)
    expect(await staleRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(staleRes.headers.get('set-cookie')).toContain('om_selected_org=;')

    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })

    const allOrgsRes = await getProjectEmployees(
      new Request(`http://localhost/api/staff/timesheets/time-projects/${PROJECT_B}/employees`, {
        method: 'GET',
        headers: { cookie: 'om_selected_org=__all__' },
      }),
    )
    expect(allOrgsRes.status).toBe(400)
    expect(await allOrgsRes.json()).toMatchObject({ code: 'organization_scope_required' })
  })
})

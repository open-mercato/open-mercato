/**
 * Tenant task-permission settings route + reader.
 *
 * Four properties are load-bearing and are asserted through the real handlers:
 *
 * 1. The read FAILS TO `true` — the new, narrower model. A broken config must
 *    never silently reopen every task in the tenant.
 * 2. `tenantId` comes from the authenticated context, never from the body.
 * 3. The write is tenant-scoped and never organization-scoped.
 * 4. Toggling the flag cannot affect an act decision — `actable`/`claimable`
 *    are identical with the flag on and off, for every principal.
 */

import { describe, test, expect, jest, beforeEach } from '@jest/globals'
import { GET as getTaskSettings, PUT as putTaskSettings } from '../task-settings/route'
import {
  TASK_PERMISSIONS_BUSINESS_CONTEXT_KEY,
  WORKFLOWS_CONFIG_MODULE,
  readTaskPermissionsBusinessContext,
  resolveTaskVisibilityPolicy,
} from '../../lib/task-permission-settings'
import {
  decideTaskVisibility,
  type BackofficeTaskPrincipal,
  type TaskEntityAccessMap,
  type TaskFacts,
} from '../../lib/task-visibility'

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
  isSelectionRejectedByFeatureScope: jest.fn(() => false),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/crud/route-mutation-guard') as Record<string, unknown>
  return {
    ...actual,
    runRouteMutationGuards: jest.fn(async () => ({
      ok: true,
      runAfterSuccess: async () => undefined,
    })),
  }
})

const { createRequestContainer } = jest.requireMock(
  '@open-mercato/shared/lib/di/container',
) as { createRequestContainer: jest.Mock }
const { getAuthFromRequest } = jest.requireMock('@open-mercato/shared/lib/auth/server') as {
  getAuthFromRequest: jest.Mock
}
const {
  resolveOrganizationScopeForRequest,
  isSelectionRejectedByFeatureScope,
} = jest.requireMock('@open-mercato/core/modules/directory/utils/organizationScope') as {
  resolveOrganizationScopeForRequest: jest.Mock
  isSelectionRejectedByFeatureScope: jest.Mock
}
const { runRouteMutationGuards } = jest.requireMock('@open-mercato/shared/lib/crud/route-mutation-guard') as {
  runRouteMutationGuards: jest.Mock
}

const TENANT_ID = '11111111-2222-4333-8444-aaaaaaaaaaaa'
const OTHER_TENANT_ID = '11111111-2222-4333-8444-eeeeeeeeeeee'
const ORG_ID = '11111111-2222-4333-8444-bbbbbbbbbbbb'
const ORG_B_ID = '11111111-2222-4333-8444-dddddddddddd'
const ORG_C_ID = '11111111-2222-4333-8444-ffffffffffff'
const USER_ID = '11111111-2222-4333-8444-cccccccccccc'

let moduleConfigService: { getValue: jest.Mock; setValue: jest.Mock }

function useContainer(): void {
  createRequestContainer.mockResolvedValue({
    resolve: (token: string) => {
      if (token === 'moduleConfigService') return moduleConfigService
      if (token === 'rbacService') {
        return { resolveFeatureOrganizationAccess: async () => ({ unrestricted: true, filterOrganizationIds: () => [] }) }
      }
      throw new Error(`[internal] unexpected DI token ${token}`)
    },
  })
}

function jsonRequest(body: unknown): Request {
  return new Request('http://localhost/api/workflows/task-settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  moduleConfigService = {
    getValue: jest.fn(async () => true),
    setValue: jest.fn(async () => null),
  }
  useContainer()
  getAuthFromRequest.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID })
  resolveOrganizationScopeForRequest.mockImplementation(async ({ auth }: { auth?: { tenantId?: string | null } }) => ({
    selectedId: ORG_ID,
    filterIds: [ORG_ID],
    allowedIds: [ORG_ID],
    tenantId: auth?.tenantId ?? null,
  }))
  isSelectionRejectedByFeatureScope.mockReturnValue(false)
  runRouteMutationGuards.mockResolvedValue({
    ok: true,
    runAfterSuccess: async () => undefined,
  })
})

describe('GET /api/workflows/task-settings', () => {
  test('pairs the fresh tenant boolean with its exact version and skips the cache', async () => {
    const row = { value: false, updatedAt: '2026-07-29T14:00:00.000Z' }
    const getScopedRecordFresh = jest.fn(async () => row)
    Object.assign(moduleConfigService, { getScopedRecordFresh })
    const response = await getTaskSettings(new Request('http://localhost/api/workflows/task-settings'))
    await expect(response.json()).resolves.toEqual({ taskPermissionsBusinessContext: false, updatedAt: row.updatedAt })
    expect(getScopedRecordFresh).toHaveBeenCalledTimes(1)
    expect(getScopedRecordFresh).toHaveBeenCalledWith(WORKFLOWS_CONFIG_MODULE, TASK_PERMISSIONS_BUSINESS_CONTEXT_KEY, { tenantId: TENANT_ID })
    expect(moduleConfigService.getValue).not.toHaveBeenCalled()
  })

  test('inherits the instance value but does not use its timestamp for the first tenant write', async () => {
    const getScopedRecordFresh = jest.fn(async (_moduleId: string, _key: string, scope?: { tenantId: string }) =>
      scope ? null : { value: false, updatedAt: '2026-07-29T14:00:00.000Z' })
    Object.assign(moduleConfigService, { getScopedRecordFresh })
    const response = await getTaskSettings(new Request('http://localhost/api/workflows/task-settings'))
    await expect(response.json()).resolves.toEqual({
      taskPermissionsBusinessContext: false, updatedAt: '1970-01-01T00:00:00.000Z',
    })
    expect(moduleConfigService.getValue).not.toHaveBeenCalled()
  })

  test('rejects a stale settings version before a tenant write', async () => {
    Object.assign(moduleConfigService, {
      mutateScopedRecord: jest.fn(async (_module, _name, _scope, mutate) =>
        mutate({ updatedAt: '2026-07-29T14:00:00.000Z', value: true })),
    })
    const request = jsonRequest({ taskPermissionsBusinessContext: false })
    request.headers.set('x-om-ext-optimistic-lock-expected-updated-at', '2026-07-29T13:00:00.000Z')
    const response = await putTaskSettings(request)
    expect(response.status).toBe(409)
    expect(moduleConfigService.setValue).not.toHaveBeenCalled()
  })

  test('reads the tenant-scoped value', async () => {
    moduleConfigService.getValue.mockResolvedValue(false)
    const response = await getTaskSettings(
      new Request('http://localhost/api/workflows/task-settings'),
    )
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ taskPermissionsBusinessContext: false })
    expect(moduleConfigService.getValue).toHaveBeenCalledWith(
      WORKFLOWS_CONFIG_MODULE,
      TASK_PERMISSIONS_BUSINESS_CONTEXT_KEY,
      expect.objectContaining({ scope: { tenantId: TENANT_ID } }),
    )
  })

  test('never organization-scopes the read', async () => {
    await getTaskSettings(new Request('http://localhost/api/workflows/task-settings'))
    const [, , options] = moduleConfigService.getValue.mock.calls[0] as [
      string,
      string,
      { scope?: Record<string, unknown> },
    ]
    expect(Object.keys(options.scope ?? {})).toEqual(['tenantId'])
  })

  test('401s without a tenant context', async () => {
    getAuthFromRequest.mockResolvedValue({ sub: USER_ID, tenantId: null })
    const response = await getTaskSettings(
      new Request('http://localhost/api/workflows/task-settings'),
    )
    expect(response.status).toBe(401)
    expect(moduleConfigService.getValue).not.toHaveBeenCalled()
  })

  test('a failing read reports true, not the permissive legacy filter', async () => {
    moduleConfigService.getValue.mockRejectedValue(new Error('[internal] config unavailable'))
    const response = await getTaskSettings(
      new Request('http://localhost/api/workflows/task-settings'),
    )
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ taskPermissionsBusinessContext: true })
  })

  test('an unresolvable container fails closed with 503 rather than bypassing organization scope', async () => {
    createRequestContainer.mockRejectedValue(new Error('[internal] no container'))
    const response = await getTaskSettings(
      new Request('http://localhost/api/workflows/task-settings'),
    )
    expect(response.status).toBe(503)
  })
})

describe('PUT /api/workflows/task-settings', () => {
  test('rejects a caller limited to some organizations', async () => {
    createRequestContainer.mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'moduleConfigService') return moduleConfigService
        if (token === 'rbacService') {
          return { resolveFeatureOrganizationAccess: async () => ({ unrestricted: false, filterOrganizationIds: () => [] }) }
        }
        throw new Error(`[internal] unexpected DI token ${token}`)
      },
    })
    const response = await putTaskSettings(jsonRequest({ taskPermissionsBusinessContext: false }))
    expect(response.status).toBe(403)
    expect(moduleConfigService.setValue).not.toHaveBeenCalled()
  })

  test('writes the tenant-scoped value', async () => {
    const response = await putTaskSettings(jsonRequest({ taskPermissionsBusinessContext: false }))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      ok: true,
      taskPermissionsBusinessContext: false,
    })
    expect(moduleConfigService.setValue).toHaveBeenCalledWith(
      WORKFLOWS_CONFIG_MODULE,
      TASK_PERMISSIONS_BUSINESS_CONTEXT_KEY,
      false,
      { tenantId: TENANT_ID },
    )
  })

  test('takes the tenant id from auth even when the body supplies one', async () => {
    await putTaskSettings(
      jsonRequest({ taskPermissionsBusinessContext: false, tenantId: OTHER_TENANT_ID }),
    )
    const [, , , scope] = moduleConfigService.setValue.mock.calls[0] as [
      string,
      string,
      unknown,
      { tenantId: string },
    ]
    expect(scope).toEqual({ tenantId: TENANT_ID })
  })

  test('rejects a non-boolean value', async () => {
    const response = await putTaskSettings(jsonRequest({ taskPermissionsBusinessContext: 'false' }))
    expect(response.status).toBe(400)
    expect(moduleConfigService.setValue).not.toHaveBeenCalled()
  })

  test('rejects invalid JSON', async () => {
    const response = await putTaskSettings(
      new Request('http://localhost/api/workflows/task-settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: 'not json',
      }),
    )
    expect(response.status).toBe(400)
    expect(moduleConfigService.setValue).not.toHaveBeenCalled()
  })

  test('401s without a tenant context', async () => {
    getAuthFromRequest.mockResolvedValue(null)
    const response = await putTaskSettings(jsonRequest({ taskPermissionsBusinessContext: false }))
    expect(response.status).toBe(401)
    expect(moduleConfigService.setValue).not.toHaveBeenCalled()
  })

  test('refuses rather than silently dropping the write when storage is unavailable', async () => {
    createRequestContainer.mockRejectedValue(new Error('[internal] no container'))
    const response = await putTaskSettings(jsonRequest({ taskPermissionsBusinessContext: false }))
    expect(response.status).toBe(503)
  })
})

describe('organization scope enforcement on /api/workflows/task-settings', () => {
  test('fails closed with 403 on missing or mismatched resolved tenantId for GET and PUT', async () => {
    for (const badTenantId of [null, OTHER_TENANT_ID]) {
      resolveOrganizationScopeForRequest.mockResolvedValueOnce({
        selectedId: ORG_ID,
        filterIds: [ORG_ID],
        allowedIds: [ORG_ID],
        tenantId: badTenantId,
      })
      const getRes = await getTaskSettings(new Request('http://localhost/api/workflows/task-settings'))
      expect(getRes.status).toBe(403)
      expect(getRes.headers.get('set-cookie')).toBeNull()

      resolveOrganizationScopeForRequest.mockResolvedValueOnce({
        selectedId: ORG_ID,
        filterIds: [ORG_ID],
        allowedIds: [ORG_ID],
        tenantId: badTenantId,
      })
      const putRes = await putTaskSettings(jsonRequest({ taskPermissionsBusinessContext: false }))
      expect(putRes.status).toBe(403)
      expect(putRes.headers.get('set-cookie')).toBeNull()
    }
    expect(moduleConfigService.getValue).not.toHaveBeenCalled()
    expect(moduleConfigService.setValue).not.toHaveBeenCalled()
  })

  test('fails closed with 403 on explicitly empty allowedIds or filterIds without expiring cookie', async () => {
    const emptyScopes = [
      { selectedId: null, filterIds: [ORG_ID], allowedIds: [], tenantId: TENANT_ID },
      { selectedId: null, filterIds: [], allowedIds: [ORG_ID], tenantId: TENANT_ID },
      { selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT_ID },
    ]
    for (const scope of emptyScopes) {
      resolveOrganizationScopeForRequest.mockResolvedValueOnce(scope)
      const getRes = await getTaskSettings(new Request('http://localhost/api/workflows/task-settings'))
      expect(getRes.status).toBe(403)
      expect(getRes.headers.get('set-cookie')).toBeNull()

      resolveOrganizationScopeForRequest.mockResolvedValueOnce(scope)
      const putRes = await putTaskSettings(jsonRequest({ taskPermissionsBusinessContext: false }))
      expect(putRes.status).toBe(403)
      expect(putRes.headers.get('set-cookie')).toBeNull()
    }
    expect(moduleConfigService.getValue).not.toHaveBeenCalled()
    expect(moduleConfigService.setValue).not.toHaveBeenCalled()
  })

  test('fails closed with 403 on feature-scope-rejected selection without expiring om_selected_org', async () => {
    const rejectedScope = {
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_ID],
      tenantId: TENANT_ID,
      selectionRejected: true,
    }
    isSelectionRejectedByFeatureScope.mockReturnValue(true)

    resolveOrganizationScopeForRequest.mockResolvedValueOnce(rejectedScope)
    const getRes = await getTaskSettings(new Request('http://localhost/api/workflows/task-settings'))
    expect(getRes.status).toBe(403)
    expect(getRes.headers.get('set-cookie')).toBeNull()

    resolveOrganizationScopeForRequest.mockResolvedValueOnce(rejectedScope)
    const putRes = await putTaskSettings(jsonRequest({ taskPermissionsBusinessContext: false }))
    expect(putRes.status).toBe(403)
    expect(putRes.headers.get('set-cookie')).toBeNull()
    expect(moduleConfigService.setValue).not.toHaveBeenCalled()
  })

  test('returns 422 organization_selection_invalid on selectionRejected, expiring cookie on GET only', async () => {
    const rejectedScope = {
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_ID],
      tenantId: TENANT_ID,
      selectionRejected: true,
    }
    isSelectionRejectedByFeatureScope.mockReturnValue(false)

    resolveOrganizationScopeForRequest.mockResolvedValueOnce(rejectedScope)
    const getRes = await getTaskSettings(new Request('http://localhost/api/workflows/task-settings'))
    expect(getRes.status).toBe(422)
    await expect(getRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(getRes.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(getRes.headers.get('set-cookie')).toContain('Max-Age=0')

    // PUT fails before body parsing and preserves om_selected_org cookie
    resolveOrganizationScopeForRequest.mockResolvedValueOnce(rejectedScope)
    const badJsonPut = new Request('http://localhost/api/workflows/task-settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: 'not-json',
    })
    const putRes = await putTaskSettings(badJsonPut)
    expect(putRes.status).toBe(422)
    await expect(putRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(putRes.headers.get('set-cookie')).toBeNull()
    expect(runRouteMutationGuards).not.toHaveBeenCalled()
    expect(moduleConfigService.setValue).not.toHaveBeenCalled()
  })

  test('fails closed with 403 when derived organizationId is outside allowedIds or filterIds', async () => {
    resolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: ORG_C_ID,
      filterIds: [ORG_ID],
      allowedIds: [ORG_ID],
      tenantId: TENANT_ID,
    })
    expect((await getTaskSettings(new Request('http://localhost/api/workflows/task-settings'))).status).toBe(403)

    resolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: ORG_C_ID,
      filterIds: [ORG_ID],
      allowedIds: [ORG_ID],
      tenantId: TENANT_ID,
    })
    expect((await putTaskSettings(jsonRequest({ taskPermissionsBusinessContext: false }))).status).toBe(403)
    expect(moduleConfigService.setValue).not.toHaveBeenCalled()
  })

  test('fails closed with 503 when scope resolution throws', async () => {
    resolveOrganizationScopeForRequest.mockRejectedValueOnce(new Error('[internal] db down'))
    expect((await getTaskSettings(new Request('http://localhost/api/workflows/task-settings'))).status).toBe(503)

    resolveOrganizationScopeForRequest.mockRejectedValueOnce(new Error('[internal] db down'))
    expect((await putTaskSettings(jsonRequest({ taskPermissionsBusinessContext: false }))).status).toBe(503)
    expect(moduleConfigService.setValue).not.toHaveBeenCalled()
  })

  test('threads validated selected organizationId and organizationScope into mutation guards instead of raw auth.orgId', async () => {
    const selectedScope = {
      selectedId: ORG_B_ID,
      filterIds: [ORG_B_ID],
      allowedIds: [ORG_ID, ORG_B_ID],
      tenantId: TENANT_ID,
    }
    resolveOrganizationScopeForRequest.mockResolvedValueOnce(selectedScope)

    const response = await putTaskSettings(jsonRequest({ taskPermissionsBusinessContext: false }))
    expect(response.status).toBe(200)
    expect(runRouteMutationGuards).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: expect.objectContaining({
          tenantId: TENANT_ID,
          userId: USER_ID,
          organizationId: ORG_B_ID,
          organizationScope: selectedScope,
        }),
      }),
    )
  })

  test('allows all-organizations scope (selectedId: null) and passes organizationId: null instead of home auth.orgId', async () => {
    const allOrgsScope = {
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_ID,
    }
    resolveOrganizationScopeForRequest.mockResolvedValueOnce(allOrgsScope)
    expect((await getTaskSettings(new Request('http://localhost/api/workflows/task-settings'))).status).toBe(200)

    resolveOrganizationScopeForRequest.mockResolvedValueOnce(allOrgsScope)
    const putRes = await putTaskSettings(jsonRequest({ taskPermissionsBusinessContext: false }))
    expect(putRes.status).toBe(200)
    expect(runRouteMutationGuards).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: expect.objectContaining({
          tenantId: TENANT_ID,
          organizationId: null,
          organizationScope: allOrgsScope,
        }),
      }),
    )
  })

  test('derives single allowed/filter organizationId when selectedId is null, and null when multiple organizations are allowed', async () => {
    const singleFilterScope = {
      selectedId: null,
      filterIds: [ORG_B_ID],
      allowedIds: [ORG_ID, ORG_B_ID],
      tenantId: TENANT_ID,
    }
    resolveOrganizationScopeForRequest.mockResolvedValueOnce(singleFilterScope)
    expect((await putTaskSettings(jsonRequest({ taskPermissionsBusinessContext: false }))).status).toBe(200)
    expect(runRouteMutationGuards).toHaveBeenLastCalledWith(
      expect.objectContaining({
        auth: expect.objectContaining({
          organizationId: ORG_B_ID,
          organizationScope: singleFilterScope,
        }),
      }),
    )

    const multiAllowedScope = {
      selectedId: null,
      filterIds: [ORG_ID, ORG_B_ID],
      allowedIds: [ORG_ID, ORG_B_ID],
      tenantId: TENANT_ID,
    }
    resolveOrganizationScopeForRequest.mockResolvedValueOnce(multiAllowedScope)
    expect((await putTaskSettings(jsonRequest({ taskPermissionsBusinessContext: false }))).status).toBe(200)
    expect(runRouteMutationGuards).toHaveBeenLastCalledWith(
      expect.objectContaining({
        auth: expect.objectContaining({
          organizationId: null,
          organizationScope: multiAllowedScope,
        }),
      }),
    )
  })
})

describe('readTaskPermissionsBusinessContext', () => {
  test('only an explicitly false value opts a tenant out', async () => {
    const cases: [unknown, boolean][] = [
      [true, true],
      [false, false],
      ['false', false],
      ['true', true],
      [null, true],
      [undefined, true],
      ['nonsense', true],
      [{}, true],
    ]
    for (const [stored, expected] of cases) {
      const service = { getValue: jest.fn(async () => stored), setValue: jest.fn() }
      await expect(readTaskPermissionsBusinessContext(service, TENANT_ID)).resolves.toBe(expected)
    }
  })

  test('a missing service is not an opt-out', async () => {
    await expect(readTaskPermissionsBusinessContext(null, TENANT_ID)).resolves.toBe(true)
  })
})

/**
 * Design §6.2, the one-line summary for the reviewer: *the opt-out is a SELECT
 * filter, not an authorization mode.* Asserted here rather than only in the
 * predicate's own suite because this is the file that produces the flag.
 */
describe('the opt-out cannot affect an act decision', () => {
  const emptyAccess: TaskEntityAccessMap = new Map()

  function principal(overrides: Partial<BackofficeTaskPrincipal> = {}): BackofficeTaskPrincipal {
    return {
      kind: 'backoffice',
      userId: USER_ID,
      tenantId: TENANT_ID,
      organizationIds: [ORG_ID],
      roleNames: [],
      grantedFeatures: ['workflows.tasks.view'],
      isSuperAdmin: false,
      ...overrides,
    }
  }

  function task(overrides: Partial<TaskFacts> = {}): TaskFacts {
    return {
      id: 'task-1',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      status: 'PENDING',
      assignedTo: null,
      assigneeKind: 'user',
      assignedToRoles: null,
      claimedBy: null,
      entityBindings: [],
      ...overrides,
    }
  }

  const scenarios: [string, BackofficeTaskPrincipal, TaskFacts][] = [
    ['an unrelated reader', principal(), task({ assignedTo: 'someone-else' })],
    ['the assignee', principal(), task({ assignedTo: USER_ID })],
    [
      'a role-queue member',
      principal({ roleNames: ['approver'] }),
      task({ assignedToRoles: ['approver'] }),
    ],
    [
      'a claimant',
      principal(),
      task({ assignedTo: 'someone-else', claimedBy: USER_ID, status: 'IN_PROGRESS' }),
    ],
    [
      'an administrator',
      principal({ grantedFeatures: ['workflows.tasks.view', 'workflows.tasks.view_all'] }),
      task({ assignedTo: 'someone-else' }),
    ],
  ]

  test.each(scenarios)('%s gets identical actable/claimable either way', (_label, who, what) => {
    const enabled = decideTaskVisibility(who, what, emptyAccess, { businessContextEnabled: true })
    const disabled = decideTaskVisibility(who, what, emptyAccess, { businessContextEnabled: false })
    expect({ actable: disabled.actable, claimable: disabled.claimable }).toEqual({
      actable: enabled.actable,
      claimable: enabled.claimable,
    })
  })

  test('the opt-out is additive on reads — it never hides a row the new model shows', () => {
    for (const [, who, what] of scenarios) {
      const enabled = decideTaskVisibility(who, what, emptyAccess, { businessContextEnabled: true })
      const disabled = decideTaskVisibility(who, what, emptyAccess, {
        businessContextEnabled: false,
      })
      if (enabled.visible) expect(disabled.visible).toBe(true)
    }
  })

  test('a cross-tenant row stays denied with the flag off', () => {
    const decision = decideTaskVisibility(
      principal(),
      task({ tenantId: OTHER_TENANT_ID, assignedTo: USER_ID }),
      emptyAccess,
      { businessContextEnabled: false },
    )
    expect(decision).toEqual({
      visible: false,
      actable: false,
      claimable: false,
      reason: 'denied:tenant',
    })
  })

  test('resolveTaskVisibilityPolicy hands the predicate the stored answer', async () => {
    const service = { getValue: jest.fn(async () => false), setValue: jest.fn() }
    await expect(resolveTaskVisibilityPolicy(service, TENANT_ID)).resolves.toEqual({
      businessContextEnabled: false,
    })
  })
})

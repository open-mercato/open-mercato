import { describe, test, expect, jest, beforeEach } from '@jest/globals'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { writeWorkflowSettings } from '../settings-write'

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

const { runRouteMutationGuards } = jest.requireMock('@open-mercato/shared/lib/crud/route-mutation-guard') as {
  runRouteMutationGuards: jest.Mock
}

const TENANT_ID = '11111111-2222-4333-8444-aaaaaaaaaaaa'
const OTHER_TENANT_ID = '11111111-2222-4333-8444-eeeeeeeeeeee'
const ORG_A_ID = '11111111-2222-4333-8444-111111111111'
const ORG_B_ID = '11111111-2222-4333-8444-222222222222'
const ORG_C_ID = '11111111-2222-4333-8444-333333333333'
const USER_ID = '11111111-2222-4333-8444-cccccccccccc'

function makeRequest(headers?: Record<string, string>): Request {
  return new Request('http://localhost/api/workflows/task-settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...(headers ?? {}) },
    body: JSON.stringify({ taskPermissionsBusinessContext: false }),
  })
}

function makeContainer(options: {
  withEm?: boolean
  aclOrganizations?: string[] | null
  orgIdsInTenant?: string[]
  setValue?: jest.Mock
  getValue?: jest.Mock
} = {}): AwilixContainer {
  const setValue = options.setValue ?? jest.fn(async () => null)
  const getValue = options.getValue ?? jest.fn(async () => true)
  const orgIds = options.orgIdsInTenant ?? [ORG_A_ID, ORG_B_ID]
  const rbacService = {
    resolveFeatureOrganizationAccess: async () => ({
      unrestricted: true,
      filterOrganizationIds: () => [],
    }),
    loadAcl: async () => ({
      isSuperAdmin: false,
      features: ['workflows.tasks.manage'],
      organizations: options.aclOrganizations === undefined ? null : options.aclOrganizations,
    }),
  }
  const em = {
    find: async (_entity: unknown, filter: Record<string, unknown>) => {
      const requested = (filter.id as { $in?: string[] } | undefined)?.$in
      const matching = requested ? orgIds.filter((id) => requested.includes(id)) : orgIds
      return matching.map((id) => ({ id, tenant: TENANT_ID, ancestorIds: [], descendantIds: [] }))
    },
    findOne: async () => null,
  }

  return {
    resolve: (token: string) => {
      if (token === 'moduleConfigService') return { getValue, setValue }
      if (token === 'rbacService') return rbacService
      if (token === 'em' && options.withEm) return em
      throw new Error(`[internal] unexpected DI token ${token}`)
    },
  } as unknown as AwilixContainer
}

beforeEach(() => {
  jest.clearAllMocks()
  runRouteMutationGuards.mockResolvedValue({
    ok: true,
    runAfterSuccess: async () => undefined,
  })
})

describe('writeWorkflowSettings backward-compatible auth contract', () => {
  test('accepts legacy { sub, tenantId, orgId } input and preserves orgId in mutation guards without em', async () => {
    const setValue = jest.fn(async () => null)
    const container = makeContainer({ withEm: false, setValue })

    const response = await writeWorkflowSettings(
      container,
      makeRequest(),
      { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A_ID },
      ['workflows.tasks.manage'],
      'task_permissions_business_context',
      { taskPermissionsBusinessContext: false },
      (payload) => payload.taskPermissionsBusinessContext,
      (value, version) => ({ ...version, ok: true, taskPermissionsBusinessContext: value }),
    )

    expect(response.status).toBe(200)
    expect(setValue).toHaveBeenCalledWith(
      'workflows',
      'task_permissions_business_context',
      false,
      { tenantId: TENANT_ID },
    )
    expect(runRouteMutationGuards).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: expect.objectContaining({
          tenantId: TENANT_ID,
          userId: USER_ID,
          organizationId: ORG_A_ID,
          organizationScope: expect.objectContaining({
            selectedId: ORG_A_ID,
            tenantId: TENANT_ID,
          }),
        }),
      }),
    )
  })

  test('accepts legacy { sub, tenantId } without orgId and AuthContext-shaped callers', async () => {
    const container = makeContainer({ withEm: false })

    const minimalRes = await writeWorkflowSettings(
      container,
      makeRequest(),
      { sub: USER_ID, tenantId: TENANT_ID },
      ['workflows.tasks.manage'],
      'task_permissions_business_context',
      { taskPermissionsBusinessContext: false },
      (payload) => payload.taskPermissionsBusinessContext,
      (value, version) => ({ ...version, ok: true, taskPermissionsBusinessContext: value }),
    )
    expect(minimalRes.status).toBe(200)
    expect(runRouteMutationGuards).toHaveBeenLastCalledWith(
      expect.objectContaining({
        auth: expect.objectContaining({
          tenantId: TENANT_ID,
          userId: USER_ID,
          organizationId: null,
        }),
      }),
    )

    const authCtx: NonNullable<AuthContext> & { tenantId: string } = {
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_B_ID,
      roles: ['admin'],
    }
    const authCtxRes = await writeWorkflowSettings(
      container,
      makeRequest(),
      authCtx,
      ['workflows.tasks.manage'],
      'task_permissions_business_context',
      { taskPermissionsBusinessContext: true },
      (payload) => payload.taskPermissionsBusinessContext,
      (value, version) => ({ ...version, ok: true, taskPermissionsBusinessContext: value }),
    )
    expect(authCtxRes.status).toBe(200)
    expect(runRouteMutationGuards).toHaveBeenLastCalledWith(
      expect.objectContaining({
        auth: expect.objectContaining({
          tenantId: TENANT_ID,
          userId: USER_ID,
          organizationId: ORG_B_ID,
        }),
      }),
    )
  })

  test('bridges legacy { sub, tenantId, orgId } to request-resolved scope when em and rbacService are available', async () => {
    const container = makeContainer({
      withEm: true,
      aclOrganizations: [ORG_A_ID, ORG_B_ID],
      orgIdsInTenant: [ORG_A_ID, ORG_B_ID],
    })

    // Request selects authorized Org B while legacy auth.orgId is home Org A
    const response = await writeWorkflowSettings(
      container,
      makeRequest({ cookie: `om_selected_org=${ORG_B_ID}` }),
      { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A_ID },
      ['workflows.tasks.manage'],
      'task_permissions_business_context',
      { taskPermissionsBusinessContext: false },
      (payload) => payload.taskPermissionsBusinessContext,
      (value, version) => ({ ...version, ok: true, taskPermissionsBusinessContext: value }),
    )

    expect(response.status).toBe(200)
    expect(runRouteMutationGuards).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: expect.objectContaining({
          tenantId: TENANT_ID,
          userId: USER_ID,
          organizationId: ORG_B_ID,
          organizationScope: expect.objectContaining({
            selectedId: ORG_B_ID,
            filterIds: [ORG_B_ID],
            tenantId: TENANT_ID,
          }),
        }),
      }),
    )
  })

  test('fails closed for legacy callers on unauthorized selection (422) or empty scope (403)', async () => {
    const setValue = jest.fn(async () => null)
    const restrictedContainer = makeContainer({
      withEm: true,
      aclOrganizations: [ORG_A_ID],
      orgIdsInTenant: [ORG_A_ID, ORG_B_ID],
      setValue,
    })

    const rejectedRes = await writeWorkflowSettings(
      restrictedContainer,
      makeRequest({ cookie: `om_selected_org=${ORG_C_ID}` }),
      { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A_ID },
      ['workflows.tasks.manage'],
      'task_permissions_business_context',
      { taskPermissionsBusinessContext: false },
      (payload) => payload.taskPermissionsBusinessContext,
      (value, version) => ({ ...version, ok: true, taskPermissionsBusinessContext: value }),
    )
    expect(rejectedRes.status).toBe(422)
    await expect(rejectedRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(rejectedRes.headers.get('set-cookie')).toBeNull()

    const emptyScopeContainer = makeContainer({
      withEm: true,
      aclOrganizations: [],
      orgIdsInTenant: [ORG_A_ID],
      setValue,
    })

    const emptyRes = await writeWorkflowSettings(
      emptyScopeContainer,
      makeRequest(),
      { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A_ID },
      ['workflows.tasks.manage'],
      'task_permissions_business_context',
      { taskPermissionsBusinessContext: false },
      (payload) => payload.taskPermissionsBusinessContext,
      (value, version) => ({ ...version, ok: true, taskPermissionsBusinessContext: value }),
    )
    expect(emptyRes.status).toBe(403)
    expect(runRouteMutationGuards).not.toHaveBeenCalled()
    expect(setValue).not.toHaveBeenCalled()
  })

  test('validates explicit organizationScope and rejects out-of-scope or mismatched tenant inputs', async () => {
    const setValue = jest.fn(async () => null)
    const container = makeContainer({ withEm: false, setValue })

    const invalidScopeRes = await writeWorkflowSettings(
      container,
      makeRequest(),
      {
        sub: USER_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_C_ID,
        organizationScope: {
          selectedId: ORG_C_ID,
          filterIds: [ORG_A_ID],
          allowedIds: [ORG_A_ID],
          tenantId: TENANT_ID,
        },
      },
      ['workflows.tasks.manage'],
      'task_permissions_business_context',
      { taskPermissionsBusinessContext: false },
      (payload) => payload.taskPermissionsBusinessContext,
      (value, version) => ({ ...version, ok: true, taskPermissionsBusinessContext: value }),
    )

    expect(invalidScopeRes.status).toBe(403)
    expect(runRouteMutationGuards).not.toHaveBeenCalled()
    expect(setValue).not.toHaveBeenCalled()

    const mismatchedTenantRes = await writeWorkflowSettings(
      container,
      makeRequest(),
      {
        sub: USER_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_A_ID,
        organizationScope: {
          selectedId: ORG_A_ID,
          filterIds: [ORG_A_ID],
          allowedIds: [ORG_A_ID],
          tenantId: OTHER_TENANT_ID,
        },
      },
      ['workflows.tasks.manage'],
      'task_permissions_business_context',
      { taskPermissionsBusinessContext: false },
      (payload) => payload.taskPermissionsBusinessContext,
      (value, version) => ({ ...version, ok: true, taskPermissionsBusinessContext: value }),
    )

    expect(mismatchedTenantRes.status).toBe(403)
    expect(runRouteMutationGuards).not.toHaveBeenCalled()
    expect(setValue).not.toHaveBeenCalled()
  })

  test('accepts explicit organizationId without organizationScope', async () => {
    const container = makeContainer({ withEm: false })

    const response = await writeWorkflowSettings(
      container,
      makeRequest(),
      { sub: USER_ID, tenantId: TENANT_ID, organizationId: ORG_B_ID },
      ['workflows.tasks.manage'],
      'task_permissions_business_context',
      { taskPermissionsBusinessContext: false },
      (payload) => payload.taskPermissionsBusinessContext,
      (value, version) => ({ ...version, ok: true, taskPermissionsBusinessContext: value }),
    )

    expect(response.status).toBe(200)
    expect(runRouteMutationGuards).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: {
          tenantId: TENANT_ID,
          userId: USER_ID,
          organizationId: ORG_B_ID,
        },
      }),
    )
  })
})

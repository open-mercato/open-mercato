import { NextRequest } from 'next/server'
import { z } from 'zod'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  OPTIMISTIC_LOCK_CONFLICT_CODE,
  OPTIMISTIC_LOCK_CONFLICT_ERROR,
  OPTIMISTIC_LOCK_HEADER_NAME,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { getToolRegistry } from '../../../lib/tool-registry'
import type { AiToolDefinition } from '../../../lib/types'
import { DELETE, GET, PUT } from '../route'

const getAuthFromRequestMock = jest.fn()
const createRequestContainerMock = jest.fn()
const resolveFeatureCheckContextMock = jest.fn()
const getSelectedOrganizationFromRequestMock = jest.fn()
const runRouteMutationGuardsMock = jest.fn()
const runAfterSuccessMock = jest.fn()
const loadAllModuleToolsMock = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainerMock(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: (...args: unknown[]) => resolveFeatureCheckContextMock(...args),
  getSelectedOrganizationFromRequest: (...args: unknown[]) => getSelectedOrganizationFromRequestMock(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => runRouteMutationGuardsMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string, fallback?: string) => fallback ?? key,
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

jest.mock('../../../lib/tool-loader', () => ({
  loadAllModuleTools: (...args: unknown[]) => loadAllModuleToolsMock(...args),
}))

jest.mock('../../../lib/mcp-agent-tool-results', () => ({
  filterRunnableAgentTools: async (tools: unknown[]) => tools,
}))

function makeRequest(method: 'GET' | 'PUT' | 'DELETE', body?: unknown, headers: Record<string, string> = {}) {
  return new NextRequest('http://localhost/api/ai_assistant/mcp-policies', {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
}

function makeTool(name: string, extra: Partial<AiToolDefinition> = {}): AiToolDefinition {
  return {
    name,
    description: `Tool ${name}`,
    inputSchema: z.object({}),
    handler: async () => ({ ok: true }),
    requiredFeatures: ['catalog.view'],
    ...extra,
  }
}

describe('/api/ai_assistant/mcp-policies route', () => {
  const savedEnv = { ...process.env }
  const commandExecuteMock = jest.fn()
  const userHasAllFeaturesMock = jest.fn()
  const resolveFeatureOrganizationAccessMock = jest.fn()
  const loadAclMock = jest.fn()
  let policyRows: Array<Record<string, unknown>> = []

  function setupContainer(overrides: { orgName?: string | null } = {}) {
    const em = {
      fork: () => em,
      find: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
        return policyRows.filter((row) => {
          if (where.tenantId && row.tenantId !== where.tenantId) return false
          if (where.deletedAt === null && row.deletedAt != null) return false
          if (where.organizationId === null && row.organizationId !== null) return false
          if (typeof where.organizationId === 'string' && row.organizationId !== where.organizationId) return false
          return true
        })
      }),
      findOne: jest.fn(async () => (overrides.orgName ? { id: 'org-1', name: overrides.orgName } : null)),
    }
    const rbacService = {
      userHasAllFeatures: (...args: unknown[]) => userHasAllFeaturesMock(...args),
      resolveFeatureOrganizationAccess: (...args: unknown[]) => resolveFeatureOrganizationAccessMock(...args),
      loadAcl: (...args: unknown[]) => loadAclMock(...args),
    }
    const container = {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'rbacService') return rbacService
        if (name === 'commandBus') return { execute: commandExecuteMock }
        return null
      },
    }
    createRequestContainerMock.mockResolvedValue(container)
    return { container, em, rbacService }
  }

  beforeEach(() => {
    delete process.env.OM_MCP_MUTATION_MODE
    delete process.env.OM_MCP_MAX_MUTATION_MODE
    delete process.env.OM_MCP_TOOL_ALLOWLIST
    delete process.env.OM_MCP_TOOL_DENYLIST
    policyRows = []
    getAuthFromRequestMock.mockReset()
    createRequestContainerMock.mockReset()
    resolveFeatureCheckContextMock.mockReset()
    getSelectedOrganizationFromRequestMock.mockReset()
    runRouteMutationGuardsMock.mockReset()
    runAfterSuccessMock.mockReset()
    loadAllModuleToolsMock.mockResolvedValue(undefined)
    commandExecuteMock.mockReset()
    userHasAllFeaturesMock.mockReset()
    resolveFeatureOrganizationAccessMock.mockReset()
    loadAclMock.mockReset()

    runRouteMutationGuardsMock.mockResolvedValue({ ok: true, runAfterSuccess: runAfterSuccessMock })
    getSelectedOrganizationFromRequestMock.mockReturnValue('org-1')
    resolveFeatureCheckContextMock.mockResolvedValue({
      organizationId: 'org-1',
      scope: { tenantId: 'tenant-1', selectedId: 'org-1', filterIds: ['org-1'], allowedIds: ['org-1'] },
    })
    getAuthFromRequestMock.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      isSuperAdmin: false,
    })
    userHasAllFeaturesMock.mockResolvedValue(true)
    resolveFeatureOrganizationAccessMock.mockResolvedValue({ unrestricted: true })
    loadAclMock.mockResolvedValue({ features: ['catalog.view'], isSuperAdmin: false })

    const registry = getToolRegistry()
    registry.clear()
    registry.registerTool(makeTool('customers.list_people', { isMutation: false, requiredFeatures: ['customers.view'] }), { moduleId: 'customers' })
    registry.registerTool(makeTool('staff.start_timer', { isMutation: true, requiredFeatures: ['staff.manage'], external: { expose: true, allowMutation: true } }), { moduleId: 'staff' })
    registry.registerTool(
      makeTool('customers.manage_deal_comment', {
        isMutation: true,
        isDestructive: (input: unknown) => (input as { op?: string })?.op === 'delete',
        requiredFeatures: ['customers.manage'],
      }),
      { moduleId: 'customers' },
    )
    registry.registerTool(
      makeTool('execute', {
        isMutation: true,
        isDestructive: true,
        mcp: { approvalMode: 'refuse', explicitDirectOnly: true },
        requiredFeatures: ['ai_assistant.view'],
      }),
      { moduleId: 'ai_assistant' },
    )
  })

  afterAll(() => {
    process.env = savedEnv
    getToolRegistry().clear()
  })

  it('returns 200 with canManage: false and filters tools by caller features for view/settings-only users, while PUT/DELETE return 403', async () => {
    setupContainer({ orgName: 'Acme Org' })
    userHasAllFeaturesMock.mockResolvedValue(false)
    loadAclMock.mockResolvedValue({ features: ['customers.view'], isSuperAdmin: false })

    const getRes = await GET(makeRequest('GET'))
    expect(getRes.status).toBe(200)
    const getBody = await getRes.json()
    expect(getBody.canManage).toBe(false)
    expect(getBody.scope).toEqual({ kind: 'organization', organizationId: 'org-1', organizationName: 'Acme Org' })
    expect(getBody.tools.map((t: { name: string }) => t.name)).toEqual(['customers.list_people'])

    const putRes = await PUT(makeRequest('PUT', { overrides: { 'staff.start_timer': 'direct' } }))
    expect(putRes.status).toBe(403)

    const delRes = await DELETE(makeRequest('DELETE'))
    expect(delRes.status).toBe(403)
  })

  it('blocks om_selected_org=__all__ with 403 tenant_wide_authority_required for org-restricted managers without mutating any org', async () => {
    setupContainer()
    getSelectedOrganizationFromRequestMock.mockReturnValue('__all__')
    // Simulate dispatcher narrowing scope to org-1 despite __all__ cookie
    resolveFeatureCheckContextMock.mockResolvedValue({
      organizationId: 'org-1',
      scope: { tenantId: 'tenant-1', selectedId: 'org-1', filterIds: ['org-1'], allowedIds: ['org-1'] },
    })
    userHasAllFeaturesMock.mockResolvedValue(true)
    resolveFeatureOrganizationAccessMock.mockResolvedValue({ unrestricted: false })

    const getRes = await GET(makeRequest('GET'))
    expect(getRes.status).toBe(200)
    const getBody = await getRes.json()
    expect(getBody.scope.kind).toBe('tenant')
    expect(getBody.scope.organizationId).toBeNull()
    expect(getBody.canManage).toBe(false)

    const putRes = await PUT(makeRequest('PUT', { overrides: { 'staff.start_timer': 'direct' } }))
    expect(putRes.status).toBe(403)
    const putBody = await putRes.json()
    expect(putBody.code).toBe('tenant_wide_authority_required')
    expect(commandExecuteMock).not.toHaveBeenCalled()
  })

  it('returns 400 tenant_required, 403 empty scope, and 422 organization_selection_invalid (clearing cookie on GET)', async () => {
    setupContainer()
    getAuthFromRequestMock.mockResolvedValue({ sub: 'user-1', tenantId: null, orgId: null, isSuperAdmin: false })
    resolveFeatureCheckContextMock.mockResolvedValue({
      organizationId: null,
      scope: { tenantId: null, selectedId: null, filterIds: null, allowedIds: null },
    })
    const noTenantRes = await GET(makeRequest('GET'))
    expect(noTenantRes.status).toBe(400)
    expect((await noTenantRes.json()).code).toBe('tenant_required')

    getAuthFromRequestMock.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1', isSuperAdmin: false })
    resolveFeatureCheckContextMock.mockResolvedValue({
      organizationId: null,
      scope: { tenantId: 'tenant-1', selectedId: null, filterIds: [], allowedIds: [] },
    })
    const emptyScopeRes = await GET(makeRequest('GET'))
    expect(emptyScopeRes.status).toBe(403)

    resolveFeatureCheckContextMock.mockResolvedValue({
      organizationId: 'org-1',
      scope: { tenantId: 'tenant-1', selectedId: 'org-1', filterIds: ['org-1'], allowedIds: ['org-1'], selectionRejected: true },
    })
    const rejectedRes = await GET(makeRequest('GET'))
    expect(rejectedRes.status).toBe(422)
    expect((await rejectedRes.json()).code).toBe('organization_selection_invalid')
    expect(rejectedRes.headers.get('set-cookie')).toContain('Max-Age=0')
  })

  it('scopes superadmin with auth.orgId=null to the selected organization when om_selected_org is set, and separates storedOverride from inheritedTenantOverride', async () => {
    policyRows = [
      {
        id: 'row-tenant',
        tenantId: 'tenant-1',
        organizationId: null,
        toolName: 'staff.start_timer',
        mutationMode: 'direct',
        createdAt: new Date('2026-12-23T09:00:00.000Z'),
        updatedAt: new Date('2026-12-23T09:00:00.000Z'),
        deletedAt: null,
      },
    ]
    setupContainer({ orgName: 'Selected Org' })
    getAuthFromRequestMock.mockResolvedValue({ sub: 'super-1', tenantId: 'tenant-1', orgId: null, isSuperAdmin: true })
    getSelectedOrganizationFromRequestMock.mockReturnValue('org-2')
    resolveFeatureCheckContextMock.mockResolvedValue({
      organizationId: 'org-2',
      scope: { tenantId: 'tenant-1', selectedId: 'org-2', filterIds: ['org-2'], allowedIds: null },
    })

    const res = await GET(makeRequest('GET', undefined, { cookie: 'om_selected_org=org-2' }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.scope).toEqual({
      kind: 'organization',
      organizationId: 'org-2',
      organizationName: 'Selected Org',
    })
    const timer = body.tools.find((t: { name: string }) => t.name === 'staff.start_timer')
    expect(timer.effectiveMutationMode).toBe('direct')
    expect(timer.mutationModeSource).toBe('tenant_override')
    expect(timer.storedOverride).toBeNull()
    expect(timer.inheritedTenantOverride).toBe('direct')
  })

  it('uses dispatcher-supplied context.auth without calling getAuthFromRequest and scopes non-superadmin selectedOrg != homeOrg', async () => {
    policyRows = [
      {
        id: 'row-tenant',
        tenantId: 'tenant-1',
        organizationId: null,
        toolName: 'staff.start_timer',
        mutationMode: 'deny',
        createdAt: new Date('2026-12-23T09:00:00.000Z'),
        updatedAt: new Date('2026-12-23T09:00:00.000Z'),
        deletedAt: null,
      },
    ]
    setupContainer({ orgName: 'Sibling Org' })
    userHasAllFeaturesMock.mockImplementation(
      async (_userId: string, _features: string[], scope?: { organizationId?: string | null }) =>
        scope?.organizationId === 'org-1',
    )
    resolveFeatureOrganizationAccessMock.mockResolvedValue({ unrestricted: false, allowedIds: ['org-1'] })
    loadAclMock.mockResolvedValue({ features: ['staff.manage'], isSuperAdmin: false })
    getAuthFromRequestMock.mockClear()
    getSelectedOrganizationFromRequestMock.mockReturnValue('org-2')
    resolveFeatureCheckContextMock.mockResolvedValue({
      organizationId: 'org-2',
      scope: { tenantId: 'tenant-1', selectedId: 'org-2', filterIds: ['org-2'], allowedIds: ['org-1', 'org-2'] },
    })

    const dispatcherAuth = { sub: 'user-multi', tenantId: 'tenant-1', orgId: 'org-1', isSuperAdmin: false }
    const getRes = await GET(makeRequest('GET', undefined, { cookie: 'om_selected_org=org-2' }), {
      auth: dispatcherAuth,
    })
    expect(getAuthFromRequestMock).not.toHaveBeenCalled()
    expect(getRes.status).toBe(200)
    const getBody = await getRes.json()
    expect(getBody.scope).toEqual({
      kind: 'organization',
      organizationId: 'org-2',
      organizationName: 'Sibling Org',
    })
    expect(getBody.canManage).toBe(false)
    const timer = getBody.tools.find((t: { name: string }) => t.name === 'staff.start_timer')
    expect(timer.storedOverride).toBeNull()
    expect(timer.inheritedTenantOverride).toBe('deny')
    expect(timer.effectiveMutationMode).toBe('deny')

    // Manager permission only in home org-1 must be denied (403) when targeting selected org-2
    const putRes = await PUT(
      makeRequest('PUT', { overrides: { 'staff.start_timer': 'direct' } }, { cookie: 'om_selected_org=org-2' }),
      { auth: dispatcherAuth },
    )
    expect(getAuthFromRequestMock).not.toHaveBeenCalled()
    expect(putRes.status).toBe(403)
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(
      'user-multi',
      ['ai_assistant.mcp_policies.manage'],
      { tenantId: 'tenant-1', organizationId: 'org-2' },
    )
  })

  it('validates unknown tools, non-mutation tools, approval_not_supported, exceeds_env_ceiling, and destructive_confirmation_required', async () => {
    setupContainer()

    const unknownRes = await PUT(makeRequest('PUT', { overrides: { 'no.such_tool': 'direct' } }))
    expect(unknownRes.status).toBe(400)
    expect((await unknownRes.json()).code).toBe('unknown_tool')

    const readOnlyRes = await PUT(makeRequest('PUT', { overrides: { 'customers.list_people': 'direct' } }))
    expect(readOnlyRes.status).toBe(400)
    expect((await readOnlyRes.json()).code).toBe('not_a_mutation_tool')

    const refuseApprovalRes = await PUT(makeRequest('PUT', { overrides: { execute: 'approval' } }))
    expect(refuseApprovalRes.status).toBe(400)
    expect((await refuseApprovalRes.json()).code).toBe('approval_not_supported')

    // Predicate isDestructive tool requires confirmation when transitioning into direct
    const predConfirmRes = await PUT(makeRequest('PUT', { overrides: { 'customers.manage_deal_comment': 'direct' } }))
    expect(predConfirmRes.status).toBe(400)
    expect((await predConfirmRes.json()).code).toBe('destructive_confirmation_required')

    // Implicit OM_MCP_MUTATION_MODE=deny ceiling rejects approval/direct overrides
    process.env.OM_MCP_MUTATION_MODE = 'deny'
    const ceilingRes = await PUT(makeRequest('PUT', { overrides: { 'staff.start_timer': 'approval' } }))
    expect(ceilingRes.status).toBe(400)
    expect((await ceilingRes.json()).code).toBe('exceeds_env_ceiling')
  })

  it('executes command with guards, handles 409 optimistic lock conflict, and supports DELETE resetAll', async () => {
    setupContainer({ orgName: 'Acme Org' })
    commandExecuteMock.mockResolvedValueOnce({
      result: {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        changed: true,
        beforeOverrides: {},
        afterOverrides: { 'staff.start_timer': 'direct' },
        updatedAt: '2026-12-23T12:00:00.000Z',
        clearedCount: 0,
      },
      logEntry: { id: 'log-123' },
    })

    const putRes = await PUT(
      makeRequest(
        'PUT',
        { overrides: { 'staff.start_timer': 'direct' } },
        { [OPTIMISTIC_LOCK_HEADER_NAME]: '1970-01-01T00:00:00.000Z' },
      ),
    )
    expect(putRes.status).toBe(200)
    const putBody = await putRes.json()
    expect(putBody.ok).toBe(true)
    expect(putBody.actionLogId).toBe('log-123')
    expect(runRouteMutationGuardsMock).toHaveBeenCalledTimes(1)
    expect(runAfterSuccessMock).toHaveBeenCalledWith('tenant-1:org-1')
    expect(commandExecuteMock).toHaveBeenCalledWith(
      'ai_assistant.mcp_tool_policy.save',
      expect.objectContaining({
        input: expect.objectContaining({
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          overrides: { 'staff.start_timer': 'direct' },
          expectedUpdatedAt: '1970-01-01T00:00:00.000Z',
        }),
      }),
    )

    // 409 optimistic lock conflict bubbles cleanly
    commandExecuteMock.mockRejectedValueOnce(
      new CrudHttpError(409, {
        error: OPTIMISTIC_LOCK_CONFLICT_ERROR,
        code: OPTIMISTIC_LOCK_CONFLICT_CODE,
        currentUpdatedAt: '2026-12-23T12:00:01.000Z',
        expectedUpdatedAt: '2026-12-23T12:00:00.000Z',
      }),
    )
    const conflictRes = await PUT(
      makeRequest(
        'PUT',
        { overrides: { 'staff.start_timer': 'deny' } },
        { [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-12-23T12:00:00.000Z' },
      ),
    )
    expect(conflictRes.status).toBe(409)
    expect((await conflictRes.json()).code).toBe(OPTIMISTIC_LOCK_CONFLICT_CODE)

    // DELETE resetAll
    commandExecuteMock.mockResolvedValueOnce({
      result: {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        changed: true,
        beforeOverrides: { 'staff.start_timer': 'direct' },
        afterOverrides: {},
        updatedAt: '2026-12-23T12:05:00.000Z',
        clearedCount: 1,
      },
      logEntry: { id: 'log-124', undoToken: 'undo-124' },
    })
    const delRes = await DELETE(makeRequest('DELETE'))
    expect(delRes.status).toBe(200)
    expect(await delRes.json()).toEqual({
      ok: true,
      cleared: 1,
      updatedAt: '2026-12-23T12:05:00.000Z',
      actionLogId: 'log-124',
      undoToken: 'undo-124',
    })
  })
})

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: async ({ auth }: { auth: { orgId?: string } }) => auth.orgId ?? null,
  resolveOrganizationScopeForRequest: async ({ auth }: { auth: { orgId?: string } }) => ({ filterIds: auth.orgId ? [auth.orgId] : null }),
}))

import { reportAiAssistantError } from '../../../../../lib/report-ai-assistant-error'

jest.mock('../../../../../lib/report-ai-assistant-error')

import { z } from 'zod'

const authMock = jest.fn()
const loadAclMock = jest.fn()
const createRequestContainerMock = jest.fn()
const repoGetByIdMock = jest.fn()
const repoIsExecutionActiveMock = jest.fn().mockResolvedValue(false)
const ensureModuleToolsLoadedMock = jest.fn()
const getToolMock = jest.fn()

jest.mock('../../../../../lib/tool-loader', () => ({
  ensureModuleToolsLoaded: () => ensureModuleToolsLoadedMock(),
}))

jest.mock('../../../../../lib/tool-registry', () => ({
  toolRegistry: { getTool: (name: string) => getToolMock(name) },
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => authMock(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainerMock(...args),
}))

jest.mock('../../../../../data/repositories/AiPendingActionRepository', () => {
  const actual = jest.requireActual('../../../../../data/repositories/AiPendingActionRepository')
  return {
    ...actual,
    AiPendingActionRepository: jest.fn().mockImplementation(() => ({
      getById: repoGetByIdMock,
      isExecutionActive: repoIsExecutionActiveMock,
      getByIdForApprover: async (
        id: string,
        scope: { tenantId: string; organizationId?: string | null },
        viewer: { userId: string; canApproveAny: boolean },
      ) => {
        const row = await repoGetByIdMock(id, scope)
        return row && actual.canViewerAccessPendingAction(row, viewer) ? row : null
      },
    })),
  }
})

import { GET } from '../route'

const PENDING_ACTION_ID = '3b7e1f2a-6c4d-4a9e-8f1b-2c3d4e5f6a7b'
const MISSING_PENDING_ACTION_ID = '5e2b8c71-9d4a-4f3e-8b6c-7a1d2e3f4b5c'
const OTHER_TENANT_PENDING_ACTION_ID = '7f3c9a40-2b1d-4e6f-9a8b-1c2d3e4f5a6b'

function buildRequest(): Request {
  return new Request(`http://localhost/api/ai_assistant/ai/actions/${PENDING_ACTION_ID}`, {
    method: 'GET',
    headers: { 'content-type': 'application/json' },
  })
}

function buildContext(id: string) {
  return { params: Promise.resolve({ id }) }
}

function makeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: PENDING_ACTION_ID,
    agentId: 'catalog.merchandising_assistant',
    toolName: 'catalog.update_product',
    status: 'pending',
    fieldDiff: [{ field: 'title', before: 'Old', after: 'New' }],
    records: null,
    failedRecords: null,
    sideEffectsSummary: null,
    attachmentIds: [],
    targetEntityType: 'product',
    targetRecordId: 'prod_1',
    recordVersion: 'v1',
    queueMode: 'inline',
    executionResult: null,
    createdAt: new Date('2026-04-18T10:00:00.000Z'),
    expiresAt: new Date('2026-04-18T10:15:00.000Z'),
    resolvedAt: null,
    resolvedByUserId: null,
    // server-internal fields — MUST NOT leak through the serializer
    normalizedInput: { secret: 'do-not-leak' },
    createdByUserId: 'user-1',
    idempotencyKey: 'idem_abc',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    ...overrides,
  }
}

describe('GET /api/ai/actions/:id route (Step 5.7)', () => {
  let consoleErrorSpy: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    authMock.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    loadAclMock.mockResolvedValue({
      features: ['ai_assistant.view'],
      isSuperAdmin: false,
    })
    createRequestContainerMock.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'rbacService') {
          return {
            loadAcl: loadAclMock,
            hasAllFeatures: (required: string[], granted: string[]) =>
              required.every((feature) => granted.includes(feature)),
          }
        }
        if (name === 'em') {
          return {}
        }
        return null
      },
    })
  })

  afterEach(() => {
    consoleErrorSpy.mockRestore()
  })

  it('returns 401 when unauthenticated', async () => {
    authMock.mockResolvedValueOnce(null)

    const response = await GET(buildRequest() as any, buildContext(PENDING_ACTION_ID))

    expect(response.status).toBe(401)
    // 401 envelope does include `code: 'unauthenticated'` in this module's
    // routes (see chat/route.ts + prompt-override/route.ts). TC-AI-002
    // only requires "status 401 — body shape not asserted", and this route
    // follows the same shape. We still assert status only here to keep
    // contract parity with TC-AI-002 and avoid pinning downstream envelope
    // changes into this test.
  })

  it('happy path: tenant-matching id returns 200 + serialized row', async () => {
    repoGetByIdMock.mockResolvedValueOnce(makeRow())

    const response = await GET(buildRequest() as any, buildContext(PENDING_ACTION_ID))

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.id).toBe(PENDING_ACTION_ID)
    expect(body.agentId).toBe('catalog.merchandising_assistant')
    expect(body.status).toBe('pending')
    expect(body.toolName).toBe('catalog.update_product')
    expect(body.fieldDiff).toEqual([{ field: 'title', before: 'Old', after: 'New' }])
    expect(body.createdAt).toBe('2026-04-18T10:00:00.000Z')
    expect(body.expiresAt).toBe('2026-04-18T10:15:00.000Z')
    expect(body.resolvedAt).toBeNull()
    expect(body.resolvedByUserId).toBeNull()
    expect(body.queueMode).toBe('inline')
    expect(body).not.toHaveProperty('providedParameterNames')
    expect(ensureModuleToolsLoadedMock).not.toHaveBeenCalled()

    // Repository was called with the tenant/org scope from the auth context.
    expect(repoGetByIdMock).toHaveBeenCalledTimes(1)
    expect(repoGetByIdMock).toHaveBeenCalledWith(PENDING_ACTION_ID, {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
  })

  it('lists only submitted schema fields when a detailed preview is unavailable', async () => {
    repoGetByIdMock.mockResolvedValueOnce(makeRow({
      fieldDiff: [],
      targetRecordId: null,
      normalizedInput: {
        productId: 'private sample identifier',
        patch: { title: 'private sample title' },
        unregistered: 'private sample argument',
      },
    }))
    getToolMock.mockReturnValueOnce({
      inputSchema: z.object({ productId: z.string(), patch: z.object({ title: z.string() }), notes: z.string().optional() }),
    })

    const response = await GET(buildRequest() as Parameters<typeof GET>[0], buildContext(PENDING_ACTION_ID))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(getToolMock).toHaveBeenCalledWith('catalog.update_product')
    expect(body.providedParameterNames).toEqual(['productId', 'patch'])
    expect(body).not.toHaveProperty('normalizedInput')
    expect(JSON.stringify(body)).not.toContain('private sample')
    expect(JSON.stringify(body)).not.toContain('unregistered')
  })

  it('keeps only the fallback indicator when the original tool schema is unavailable', async () => {
    repoGetByIdMock.mockResolvedValueOnce(makeRow({ fieldDiff: [], targetRecordId: null }))
    getToolMock.mockReturnValueOnce(undefined)

    const response = await GET(buildRequest() as Parameters<typeof GET>[0], buildContext(PENDING_ACTION_ID))
    expect((await response.json()).providedParameterNames).toEqual([])
  })

  describe('owner / approver visibility', () => {
    const approverAcl = {
      features: ['ai_assistant.view', 'ai_assistant.pending_actions.approve'],
      isSuperAdmin: false,
    }

    it('another user without the approve feature gets 404 on a chat row', async () => {
      authMock.mockResolvedValueOnce({ sub: 'user-2', tenantId: 'tenant-1', orgId: 'org-1' })
      repoGetByIdMock.mockResolvedValueOnce(makeRow({ channel: 'agent' }))

      const response = await GET(buildRequest() as any, buildContext(PENDING_ACTION_ID))

      expect(response.status).toBe(404)
      expect((await response.json()).code).toBe('pending_action_not_found')
    })

    it('another user without the approve feature gets 404 on an MCP row', async () => {
      authMock.mockResolvedValueOnce({ sub: 'user-2', tenantId: 'tenant-1', orgId: 'org-1' })
      repoGetByIdMock.mockResolvedValueOnce(
        makeRow({ channel: 'mcp', agentId: 'ai_assistant.raw_tool' }),
      )

      const response = await GET(buildRequest() as any, buildContext(PENDING_ACTION_ID))

      expect(response.status).toBe(404)
    })

    it('an approver can read another user\'s MCP row', async () => {
      authMock.mockResolvedValueOnce({ sub: 'user-2', tenantId: 'tenant-1', orgId: 'org-1' })
      loadAclMock.mockResolvedValueOnce(approverAcl)
      repoGetByIdMock.mockResolvedValueOnce(
        makeRow({ channel: 'mcp', agentId: 'ai_assistant.raw_tool' }),
      )

      const response = await GET(buildRequest() as any, buildContext(PENDING_ACTION_ID))

      expect(response.status).toBe(200)
      expect((await response.json()).id).toBe(PENDING_ACTION_ID)
    })

    it('an approver can read another user\'s MCP row through a wildcard grant', async () => {
      authMock.mockResolvedValueOnce({ sub: 'user-2', tenantId: 'tenant-1', orgId: 'org-1' })
      loadAclMock.mockResolvedValueOnce({ features: ['ai_assistant.*'], isSuperAdmin: false })
      repoGetByIdMock.mockResolvedValueOnce(
        makeRow({ channel: 'tools-api', agentId: 'ai_assistant.raw_tool' }),
      )

      const response = await GET(buildRequest() as any, buildContext(PENDING_ACTION_ID))

      expect(response.status).toBe(200)
    })

    it('an approver still gets 404 on someone else\'s chat row', async () => {
      authMock.mockResolvedValueOnce({ sub: 'user-2', tenantId: 'tenant-1', orgId: 'org-1' })
      loadAclMock.mockResolvedValueOnce(approverAcl)
      repoGetByIdMock.mockResolvedValueOnce(makeRow({ channel: 'agent' }))

      const response = await GET(buildRequest() as any, buildContext(PENDING_ACTION_ID))

      expect(response.status).toBe(404)
    })

    it('the creator still reads their own MCP row without the approve feature', async () => {
      repoGetByIdMock.mockResolvedValueOnce(
        makeRow({ channel: 'mcp', agentId: 'ai_assistant.raw_tool' }),
      )

      const response = await GET(buildRequest() as any, buildContext(PENDING_ACTION_ID))

      expect(response.status).toBe(200)
    })
  })

  it('cross-tenant id returns 404 pending_action_not_found', async () => {
    // Repository is tenant-scoped: getById returns null when the row belongs
    // to a different tenant/org.
    repoGetByIdMock.mockResolvedValueOnce(null)

    const response = await GET(buildRequest() as any, buildContext(OTHER_TENANT_PENDING_ACTION_ID))

    expect(response.status).toBe(404)
    const body = await response.json()
    expect(body.code).toBe('pending_action_not_found')
  })

  it('returns 404 when the id is unknown (no row)', async () => {
    repoGetByIdMock.mockResolvedValueOnce(null)

    const response = await GET(buildRequest() as any, buildContext(MISSING_PENDING_ACTION_ID))

    expect(response.status).toBe(404)
    const body = await response.json()
    expect(body.code).toBe('pending_action_not_found')
  })

  it('returns 403 when the caller lacks ai_assistant.view', async () => {
    loadAclMock.mockResolvedValueOnce({
      features: ['catalog.view'],
      isSuperAdmin: false,
    })

    const response = await GET(buildRequest() as any, buildContext(PENDING_ACTION_ID))

    expect(response.status).toBe(403)
    const body = await response.json()
    expect(body.code).toBe('forbidden')
    expect(repoGetByIdMock).not.toHaveBeenCalled()
  })

  it('internal fields are never present in the response body', async () => {
    repoGetByIdMock.mockResolvedValueOnce(makeRow())

    const response = await GET(buildRequest() as any, buildContext(PENDING_ACTION_ID))

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).not.toHaveProperty('normalizedInput')
    expect(body).not.toHaveProperty('createdByUserId')
    expect(body).not.toHaveProperty('idempotencyKey')
    expect(body).not.toHaveProperty('tenantId')
    expect(body).not.toHaveProperty('organizationId')
  })

  it('returns the channel and requester like the list route', async () => {
    repoGetByIdMock.mockResolvedValueOnce(
      makeRow({ channel: 'mcp', agentId: 'ai_assistant.raw_tool', apiKeyId: 'key-1' }),
    )

    const response = await GET(buildRequest() as any, buildContext(PENDING_ACTION_ID))

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.channel).toBe('mcp')
    expect(body.requester).toEqual({ userId: 'user-1', apiKeyId: 'key-1' })
  })

  it('returns 400 when the id param is empty', async () => {
    const response = await GET(buildRequest() as any, buildContext(''))

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.code).toBe('validation_error')
  })

  it.each([
    ['a non-UUID string', 'not-a-uuid'],
    ['a 128-character string', 'a'.repeat(128)],
  ])('returns 400 validation_error without querying the database for %s', async (_label, id) => {
    const response = await GET(buildRequest() as any, buildContext(id))

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.code).toBe('validation_error')
    expect(JSON.stringify(body)).not.toContain('invalid input syntax')
    expect(repoGetByIdMock).not.toHaveBeenCalled()
  })

  it('returns 404 when the caller has no tenant scope', async () => {
    authMock.mockResolvedValueOnce({
      sub: 'user-1',
      tenantId: null,
      orgId: null,
    })

    const response = await GET(buildRequest() as any, buildContext(PENDING_ACTION_ID))

    expect(response.status).toBe(404)
    const body = await response.json()
    expect(body.code).toBe('pending_action_not_found')
    expect(repoGetByIdMock).not.toHaveBeenCalled()
  })

  it('attaches reconciliation metadata with correlationId only for executing rows', async () => {
    loadAclMock.mockResolvedValueOnce({
      features: ['ai_assistant.view', 'ai_assistant.pending_actions.approve'],
      isSuperAdmin: false,
    })
    repoGetByIdMock.mockResolvedValueOnce(
      makeRow({
        status: 'executing',
        channel: 'mcp',
        correlationId: 'corr-exec-1',
        resolvedAt: new Date(Date.now() - 3600 * 1000),
      }),
    )

    const response = await GET(buildRequest() as Parameters<typeof GET>[0], buildContext(PENDING_ACTION_ID))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.reconciliation).toMatchObject({
      eligible: true,
      stale: true,
      executionActive: false,
      correlationId: 'corr-exec-1',
      canReconcile: true,
    })
    expect(body).not.toHaveProperty('normalizedInput')
    expect(body).not.toHaveProperty('idempotencyKey')
  })

  it('marks reconciliation ineligible when execution is still actively running', async () => {
    loadAclMock.mockResolvedValueOnce({
      features: ['ai_assistant.view', 'ai_assistant.pending_actions.approve'],
      isSuperAdmin: false,
    })
    repoGetByIdMock.mockResolvedValueOnce(
      makeRow({
        status: 'executing',
        channel: 'mcp',
        correlationId: 'corr-exec-active',
        resolvedAt: new Date(Date.now() - 3600 * 1000),
      }),
    )
    repoIsExecutionActiveMock.mockResolvedValueOnce(true)

    const response = await GET(buildRequest() as Parameters<typeof GET>[0], buildContext(PENDING_ACTION_ID))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.reconciliation).toMatchObject({
      eligible: false,
      stale: true,
      executionActive: true,
      correlationId: 'corr-exec-active',
      canReconcile: true,
    })
  })

  it('omits reconciliation metadata for pending rows and sets canReconcile=false without approve feature', async () => {
    repoGetByIdMock.mockResolvedValueOnce(makeRow({ status: 'pending', correlationId: 'corr-1' }))
    const pendingBody = await (await GET(buildRequest() as Parameters<typeof GET>[0], buildContext(PENDING_ACTION_ID))).json()
    expect(pendingBody).not.toHaveProperty('reconciliation')

    repoGetByIdMock.mockResolvedValueOnce(
      makeRow({
        status: 'executing',
        correlationId: 'corr-exec-2',
        resolvedAt: new Date(Date.now() - 3600 * 1000),
      }),
    )
    const execBody = await (await GET(buildRequest() as Parameters<typeof GET>[0], buildContext(PENDING_ACTION_ID))).json()
    expect(execBody.reconciliation).toMatchObject({
      eligible: true,
      stale: true,
      canReconcile: false,
    })
  })

  it('returns 500 when the repository throws', async () => {
    const failure = new Error('Mock repository failure')
    repoGetByIdMock.mockRejectedValueOnce(failure)

    const response = await GET(
      buildRequest() as Parameters<typeof GET>[0],
      buildContext(PENDING_ACTION_ID),
    )

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({
      error: 'Failed to load pending action.',
      code: 'internal_error',
    })
    expect(reportAiAssistantError).toHaveBeenCalledWith(failure, 'ai_assistant.pending_action_load_failed')
  })
})

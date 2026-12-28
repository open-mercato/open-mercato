jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: async ({ auth }: { auth: { orgId?: string } }) => auth.orgId ?? null,
  resolveOrganizationScopeForRequest: async ({ auth }: { auth: { orgId?: string } }) => ({ filterIds: auth.orgId ? [auth.orgId] : null }),
}))

const authMock = jest.fn()
const loadAclMock = jest.fn()
const createRequestContainerMock = jest.fn()
const repoGetByIdMock = jest.fn()
const executeReconcileMock = jest.fn()
const requestHeaders = { acceptLanguage: '' }

jest.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => ({
    get: (name: string) => (name.toLowerCase() === 'accept-language' ? requestHeaders.acceptLanguage : null),
  }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => authMock(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainerMock(...args),
}))

jest.mock('../../../../../../lib/pending-action-reconcile', () => ({
  executePendingActionReconcile: (...args: unknown[]) => executeReconcileMock(...args),
}))

jest.mock('../../../../../../data/repositories/AiPendingActionRepository', () => {
  const actual = jest.requireActual('../../../../../../data/repositories/AiPendingActionRepository')
  return {
    ...actual,
    AiPendingActionRepository: jest.fn().mockImplementation(() => ({
      getById: repoGetByIdMock,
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

import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import enTranslations from '../../../../../../i18n/en.json'
import plTranslations from '../../../../../../i18n/pl.json'
import { POST } from '../route'

const PENDING_ACTION_ID = '3b7e1f2a-6c4d-4a9e-8f1b-2c3d4e5f6a7b'

function buildRequest(body: unknown = { outcome: 'not_applied', auditVerified: true }): Request {
  const init: RequestInit = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
  }
  if (typeof body === 'string') {
    init.body = body
  } else if (body !== undefined) {
    init.body = JSON.stringify(body)
  }
  return new Request(`http://localhost/api/ai_assistant/ai/actions/${PENDING_ACTION_ID}/reconcile`, init)
}

function buildContext(id = PENDING_ACTION_ID) {
  return { params: Promise.resolve({ id }) }
}

function makeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: PENDING_ACTION_ID,
    agentId: 'ai_assistant.raw_tool',
    toolName: 'catalog.update_product',
    status: 'executing',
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
    createdAt: new Date('2026-04-18T09:00:00.000Z'),
    expiresAt: new Date('2026-04-18T09:15:00.000Z'),
    resolvedAt: new Date('2026-04-18T09:01:00.000Z'),
    resolvedByUserId: 'user-1',
    channel: 'mcp',
    normalizedInput: { secret: 'must-not-leak' },
    createdByUserId: 'user-1',
    idempotencyKey: 'idem_secret',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    ...overrides,
  }
}

describe('POST /api/ai/actions/:id/reconcile', () => {
  beforeAll(() => {
    registerModules([
      {
        id: 'ai_assistant',
        translations: {
          en: enTranslations,
          pl: plTranslations,
        },
      },
    ] as Parameters<typeof registerModules>[0])
  })

  beforeEach(() => {
    jest.clearAllMocks()
    requestHeaders.acceptLanguage = ''
    authMock.mockResolvedValue({
      sub: 'approver-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      isApiKey: false,
    })
    loadAclMock.mockResolvedValue({
      features: ['ai_assistant.view', 'ai_assistant.pending_actions.approve'],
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
        if (name === 'em') return {}
        return null
      },
    })
  })

  it('returns 401 when unauthenticated', async () => {
    authMock.mockResolvedValueOnce(null)
    const response = await POST(buildRequest() as Parameters<typeof POST>[0], buildContext())
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({
      error: enTranslations['ai_assistant.pendingActions.errors.unauthenticated'],
      code: 'unauthenticated',
    })
  })

  it('returns 403 api_key_cannot_decide for API key callers', async () => {
    authMock.mockResolvedValueOnce({
      sub: 'api_key:123',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      isApiKey: true,
    })
    const response = await POST(buildRequest() as Parameters<typeof POST>[0], buildContext())
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({
      error: enTranslations['ai_assistant.pendingActions.errors.api_key_cannot_decide'],
      code: 'api_key_cannot_decide',
    })
    expect(executeReconcileMock).not.toHaveBeenCalled()
  })

  it('returns 403 when caller lacks ai_assistant.view or ai_assistant.pending_actions.approve', async () => {
    loadAclMock.mockResolvedValueOnce({ features: ['catalog.view'], isSuperAdmin: false })
    expect((await POST(buildRequest() as Parameters<typeof POST>[0], buildContext())).status).toBe(403)

    loadAclMock.mockResolvedValueOnce({ features: ['ai_assistant.view'], isSuperAdmin: false })
    expect((await POST(buildRequest() as Parameters<typeof POST>[0], buildContext())).status).toBe(403)
    expect(executeReconcileMock).not.toHaveBeenCalled()
  })

  it('allows wildcard ai_assistant.* approvers', async () => {
    loadAclMock.mockResolvedValueOnce({ features: ['ai_assistant.*'], isSuperAdmin: false })
    const row = makeRow()
    repoGetByIdMock.mockResolvedValueOnce(row)
    executeReconcileMock.mockResolvedValueOnce({
      ok: true,
      action: { ...row, status: 'failed' },
      executionResult: { error: { code: 'reconciled_not_applied', message: '' } },
    })

    const response = await POST(buildRequest() as Parameters<typeof POST>[0], buildContext())
    expect(response.status).toBe(200)
  })

  it.each([
    ['invalid UUID', 'not-a-uuid', { outcome: 'not_applied', auditVerified: true }],
    ['bad JSON', PENDING_ACTION_ID, '{bad-json'],
    ['missing auditVerified', PENDING_ACTION_ID, { outcome: 'not_applied' }],
    ['auditVerified false', PENDING_ACTION_ID, { outcome: 'not_applied', auditVerified: false }],
    ['unknown field', PENDING_ACTION_ID, { outcome: 'not_applied', auditVerified: true, extra: true }],
    ['recordId with not_applied', PENDING_ACTION_ID, { outcome: 'not_applied', auditVerified: true, recordId: 'p-1' }],
    ['reason too long', PENDING_ACTION_ID, { outcome: 'not_applied', auditVerified: true, reason: 'x'.repeat(501) }],
  ])('returns 400 validation_error for %s', async (_label, id, body) => {
    const response = await POST(buildRequest(body) as Parameters<typeof POST>[0], buildContext(id))
    expect(response.status).toBe(400)
    expect((await response.json()).code).toBe('validation_error')
    expect(repoGetByIdMock).not.toHaveBeenCalled()
    expect(executeReconcileMock).not.toHaveBeenCalled()
  })

  it('resolves validation, permission, and not-found messages in the caller locale while preserving codes', async () => {
    requestHeaders.acceptLanguage = 'pl'

    const invalidIdResponse = await POST(
      buildRequest() as Parameters<typeof POST>[0],
      buildContext('not-a-uuid'),
    )
    expect(invalidIdResponse.status).toBe(400)
    const invalidIdBody = await invalidIdResponse.json()
    expect(invalidIdBody.code).toBe('validation_error')
    expect(invalidIdBody.error).toBe(plTranslations['ai_assistant.pendingActions.errors.invalid_action_id'])
    expect(invalidIdBody.issues[0].message).toBe(
      plTranslations['ai_assistant.pendingActions.errors.validation_id_uuid'],
    )

    const unknownFieldResponse = await POST(
      buildRequest({ outcome: 'not_applied', auditVerified: true, extra: true }) as Parameters<typeof POST>[0],
      buildContext(),
    )
    expect(unknownFieldResponse.status).toBe(400)
    const unknownFieldBody = await unknownFieldResponse.json()
    expect(unknownFieldBody.code).toBe('validation_error')
    expect(unknownFieldBody.error).toBe(plTranslations['ai_assistant.pendingActions.errors.invalid_reconcile_body'])
    expect(unknownFieldBody.issues[0].message).toBe(
      plTranslations['ai_assistant.pendingActions.errors.validation_unrecognized_keys'],
    )

    loadAclMock.mockResolvedValueOnce({ features: ['ai_assistant.view'], isSuperAdmin: false })
    const forbiddenResponse = await POST(buildRequest() as Parameters<typeof POST>[0], buildContext())
    expect(forbiddenResponse.status).toBe(403)
    expect(await forbiddenResponse.json()).toEqual({
      code: 'forbidden',
      error: plTranslations['ai_assistant.pendingActions.errors.missing_required_feature'].replace(
        '{feature}',
        'ai_assistant.pending_actions.approve',
      ),
    })

    repoGetByIdMock.mockResolvedValueOnce(null)
    const notFoundResponse = await POST(buildRequest() as Parameters<typeof POST>[0], buildContext())
    expect(notFoundResponse.status).toBe(404)
    expect(await notFoundResponse.json()).toEqual({
      code: 'pending_action_not_found',
      error: plTranslations['ai_assistant.pendingActions.errors.pending_action_not_found'],
    })
  })

  it('returns 404 for missing, cross-tenant, or another user private chat row', async () => {
    repoGetByIdMock.mockResolvedValueOnce(null)
    expect((await POST(buildRequest() as Parameters<typeof POST>[0], buildContext())).status).toBe(404)

    repoGetByIdMock.mockResolvedValueOnce(makeRow({ channel: 'agent', createdByUserId: 'other-user' }))
    const response = await POST(buildRequest() as Parameters<typeof POST>[0], buildContext())
    expect(response.status).toBe(404)
    expect((await response.json()).code).toBe('pending_action_not_found')
    expect(executeReconcileMock).not.toHaveBeenCalled()
  })

  it('returns 409 when executePendingActionReconcile rejects a non-stale or still-active executing row', async () => {
    repoGetByIdMock.mockResolvedValueOnce(makeRow())
    executeReconcileMock.mockResolvedValueOnce({
      ok: false,
      status: 409,
      code: 'execution_not_stale',
      message: 'Not stale yet',
      extra: { retryAfterSeconds: 1200 },
    })

    const notStaleResponse = await POST(buildRequest() as Parameters<typeof POST>[0], buildContext())
    expect(notStaleResponse.status).toBe(409)
    expect(await notStaleResponse.json()).toMatchObject({
      code: 'execution_not_stale',
      retryAfterSeconds: 1200,
    })

    repoGetByIdMock.mockResolvedValueOnce(makeRow())
    executeReconcileMock.mockResolvedValueOnce({
      ok: false,
      status: 409,
      code: 'execution_still_active',
      message: enTranslations['ai_assistant.pendingActions.errors.execution_still_active'],
    })

    const activeResponse = await POST(buildRequest() as Parameters<typeof POST>[0], buildContext())
    expect(activeResponse.status).toBe(409)
    expect(await activeResponse.json()).toEqual({
      code: 'execution_still_active',
      error: enTranslations['ai_assistant.pendingActions.errors.execution_still_active'],
    })
  })

  it('returns 200 with whitelist-serialized pendingAction and never leaks internal fields', async () => {
    const row = makeRow()
    repoGetByIdMock.mockResolvedValueOnce(row)
    const reconciled = {
      ...row,
      status: 'confirmed',
      executionResult: {
        recordId: 'prod_1',
        reconciliation: {
          outcome: 'applied',
          auditVerified: true,
          reconciledByUserId: 'approver-1',
          reconciledAt: '2026-04-18T10:00:00.000Z',
        },
      },
    }
    executeReconcileMock.mockResolvedValueOnce({
      ok: true,
      action: reconciled,
      executionResult: reconciled.executionResult,
    })

    const response = await POST(
      buildRequest({ outcome: 'applied', auditVerified: true, recordId: 'prod_1' }) as Parameters<typeof POST>[0],
      buildContext(),
    )
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.ok).toBe(true)
    expect(body.pendingAction.status).toBe('confirmed')
    expect(body.pendingAction.executionResult.recordId).toBe('prod_1')
    expect(body.pendingAction).not.toHaveProperty('normalizedInput')
    expect(body.pendingAction).not.toHaveProperty('idempotencyKey')
    expect(body.pendingAction).not.toHaveProperty('createdByUserId')
  })

  it('sanitizes unexpected internal errors in the caller locale', async () => {
    requestHeaders.acceptLanguage = 'pl'
    repoGetByIdMock.mockRejectedValueOnce(new Error('secret db password leak'))
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const response = await POST(buildRequest() as Parameters<typeof POST>[0], buildContext())
      expect(response.status).toBe(500)
      const body = await response.json()
      expect(body.code).toBe('reconcile_internal_error')
      expect(body.error).toBe(plTranslations['ai_assistant.pendingActions.errors.reconcile_internal_error'])
      expect(JSON.stringify(body)).not.toContain('secret db password leak')
    } finally {
      errorSpy.mockRestore()
    }
  })
})

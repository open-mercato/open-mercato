jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: async ({ auth }: { auth: { orgId?: string } }) => auth.orgId ?? null,
  resolveOrganizationScopeForRequest: async ({ auth }: { auth: { orgId?: string } }) => ({ filterIds: auth.orgId ? [auth.orgId] : null }),
}))

import { reportAiAssistantError } from '../../../../../../lib/report-ai-assistant-error'

jest.mock('../../../../../../lib/report-ai-assistant-error')

const authMock = jest.fn()
const loadAclMock = jest.fn()
const createRequestContainerMock = jest.fn()
const repoGetByIdMock = jest.fn()
const repoSetStatusMock = jest.fn()
const emitEventMock = jest.fn()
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
      setStatus: repoSetStatusMock,
    })),
  }
})

import { setGlobalEventBus } from '@open-mercato/shared/modules/events'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import { AiPendingActionStateError } from '../../../../../../lib/pending-action-types'
import enTranslations from '../../../../../../i18n/en.json'
import plTranslations from '../../../../../../i18n/pl.json'
import { POST } from '../route'

const PENDING_ACTION_ID = '3b7e1f2a-6c4d-4a9e-8f1b-2c3d4e5f6a7b'
const MISSING_PENDING_ACTION_ID = '5e2b8c71-9d4a-4f3e-8b6c-7a1d2e3f4b5c'

function buildRequest(body?: unknown): Request {
  const init: RequestInit = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
  }
  if (body !== undefined) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body)
  }
  return new Request(`http://localhost/api/ai_assistant/ai/actions/${PENDING_ACTION_ID}/cancel`, init)
}

function buildContext(id: string) {
  return { params: Promise.resolve({ id }) }
}

function makeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: PENDING_ACTION_ID,
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    agentId: 'catalog.merchandising_assistant',
    toolName: 'catalog.update_product',
    status: 'pending',
    fieldDiff: [{ field: 'title', before: 'Old', after: 'New' }],
    records: null,
    failedRecords: null,
    sideEffectsSummary: null,
    recordVersion: 'v-1',
    attachmentIds: [],
    normalizedInput: { productId: 'p-1', patch: { title: 'New' } },
    queueMode: 'inline',
    executionResult: null,
    targetEntityType: 'product',
    targetRecordId: 'p-1',
    conversationId: null,
    idempotencyKey: 'idem_1',
    createdByUserId: 'user-1',
    createdAt: new Date(Date.now() - 60_000),
    expiresAt: new Date(Date.now() + 3_600_000),
    resolvedAt: null,
    resolvedByUserId: null,
    ...overrides,
  }
}

describe('POST /api/ai/actions/:id/cancel route (Step 5.9)', () => {
  let consoleErrorSpy: jest.SpyInstance
  let consoleWarnSpy: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    requestHeaders.acceptLanguage = ''
    registerModules([
      { id: 'ai_assistant', translations: { en: enTranslations, pl: plTranslations } },
    ] as unknown as Parameters<typeof registerModules>[0])
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})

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
        if (name === 'em') return {}
        if (name === 'eventBus') return { emitEvent: emitEventMock }
        return null
      },
    })

    emitEventMock.mockResolvedValue(undefined)
    setGlobalEventBus({
      emit: (eventId, payload, options) => emitEventMock(eventId, payload, options),
    })
    repoSetStatusMock.mockImplementation(
      async (id: string, status: string, _scope: unknown, extra?: any) => {
        return {
          ...makeRow({
            id,
            status,
            executionResult: extra?.executionResult ?? null,
            resolvedAt: extra?.now ?? new Date(),
            resolvedByUserId: extra?.resolvedByUserId ?? null,
          }),
        }
      },
    )
  })

  afterEach(() => {
    consoleErrorSpy.mockRestore()
    consoleWarnSpy.mockRestore()
  })

  it('refuses an API-key principal even when its role may approve', async () => {
    authMock.mockResolvedValueOnce({ sub: 'api_key:key-1', tenantId: 'tenant-1', orgId: 'org-1', isApiKey: true, keyId: 'key-1' })

    const response = await POST(buildRequest() as any, buildContext(PENDING_ACTION_ID))

    expect(response.status).toBe(403)
    expect((await response.json()).code).toBe('api_key_cannot_decide')
    expect(repoGetByIdMock).not.toHaveBeenCalled()
  })

  it('returns 401 when unauthenticated', async () => {
    authMock.mockResolvedValueOnce(null)
    const response = await POST(buildRequest() as any, buildContext(PENDING_ACTION_ID))
    expect(response.status).toBe(401)
  })

  describe('owner / approver visibility', () => {
    it('another user without the approve feature gets 404 on a chat row', async () => {
      authMock.mockResolvedValueOnce({ sub: 'user-2', tenantId: 'tenant-1', orgId: 'org-1' })
      repoGetByIdMock.mockResolvedValueOnce(makeRow({ channel: 'agent' }))

      const response = await POST(buildRequest() as any, buildContext(PENDING_ACTION_ID))

      expect(response.status).toBe(404)
      expect((await response.json()).code).toBe('pending_action_not_found')
      expect(repoSetStatusMock).not.toHaveBeenCalled()
    })

    it('another user without the approve feature gets 404 on an MCP row', async () => {
      authMock.mockResolvedValueOnce({ sub: 'user-2', tenantId: 'tenant-1', orgId: 'org-1' })
      repoGetByIdMock.mockResolvedValueOnce(makeRow({ channel: 'mcp', agentId: 'ai_assistant.raw_tool' }))

      const response = await POST(buildRequest() as any, buildContext(PENDING_ACTION_ID))

      expect(response.status).toBe(404)
      expect(repoSetStatusMock).not.toHaveBeenCalled()
    })

    it('an approver cancels another user\'s MCP row but gets 404 on their chat row', async () => {
      const approverAcl = {
        features: ['ai_assistant.view', 'ai_assistant.pending_actions.approve'],
        isSuperAdmin: false,
      }
      authMock.mockResolvedValue({ sub: 'user-2', tenantId: 'tenant-1', orgId: 'org-1' })
      loadAclMock.mockResolvedValue(approverAcl)

      repoGetByIdMock.mockResolvedValueOnce(makeRow({ channel: 'mcp', agentId: 'ai_assistant.raw_tool' }))
      const mcpResponse = await POST(buildRequest() as any, buildContext(PENDING_ACTION_ID))
      expect(mcpResponse.status).toBe(200)
      expect((await mcpResponse.json()).pendingAction.status).toBe('cancelled')

      repoGetByIdMock.mockResolvedValueOnce(makeRow({ channel: 'agent' }))
      const chatResponse = await POST(buildRequest() as any, buildContext(PENDING_ACTION_ID))
      expect(chatResponse.status).toBe(404)
    })
  })

  it('happy path: pending → cancelled returns 200 with pendingAction.status === cancelled', async () => {
    repoGetByIdMock.mockResolvedValueOnce(makeRow())

    const response = await POST(buildRequest({ reason: 'Wrong price' }) as any, buildContext(PENDING_ACTION_ID))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.ok).toBe(true)
    expect(body.pendingAction.status).toBe('cancelled')
    expect(body.pendingAction.executionResult).toEqual({
      error: { code: 'cancelled_by_user', message: 'Wrong price' },
    })
    expect(repoSetStatusMock).toHaveBeenCalledTimes(1)
    const [, nextStatus, , extra] = repoSetStatusMock.mock.calls[0]
    expect(nextStatus).toBe('cancelled')
    expect(extra).toMatchObject({ resolvedByUserId: 'user-1' })
    expect(emitEventMock).toHaveBeenCalledTimes(1)
    expect(emitEventMock.mock.calls[0][0]).toBe('ai.action.cancelled')
  })

  it('idempotent: second cancel on cancelled row returns 200 + same row without re-emitting event', async () => {
    const cancelledRow = makeRow({
      status: 'cancelled',
      resolvedAt: new Date('2026-04-18T10:30:00.000Z'),
      resolvedByUserId: 'user-1',
      executionResult: { error: { code: 'cancelled_by_user', message: 'Cancelled by user' } },
    })
    repoGetByIdMock.mockResolvedValueOnce(cancelledRow)

    const response = await POST(buildRequest() as any, buildContext(PENDING_ACTION_ID))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.ok).toBe(true)
    expect(body.pendingAction.status).toBe('cancelled')
    expect(repoSetStatusMock).not.toHaveBeenCalled()
    expect(emitEventMock).not.toHaveBeenCalled()
  })

  it('409 expired: expiresAt in the past flips to expired and returns 409', async () => {
    const expiredRow = makeRow({ expiresAt: new Date('2020-01-01T00:00:00.000Z') })
    repoGetByIdMock.mockResolvedValueOnce(expiredRow)

    const response = await POST(buildRequest() as any, buildContext(PENDING_ACTION_ID))
    expect(response.status).toBe(409)
    const body = await response.json()
    expect(body.code).toBe('expired')
    // expired branch performs a setStatus('expired', ...) + emits ai.action.expired
    expect(repoSetStatusMock).toHaveBeenCalledTimes(1)
    const [, nextStatus] = repoSetStatusMock.mock.calls[0]
    expect(nextStatus).toBe('expired')
    expect(emitEventMock).toHaveBeenCalledTimes(1)
    expect(emitEventMock.mock.calls[0][0]).toBe('ai.action.expired')
  })

  it('409 invalid_status: already confirmed', async () => {
    repoGetByIdMock.mockResolvedValueOnce(makeRow({ status: 'confirmed' }))

    const response = await POST(buildRequest() as any, buildContext(PENDING_ACTION_ID))
    expect(response.status).toBe(409)
    const body = await response.json()
    expect(body.code).toBe('invalid_status')
    expect(repoSetStatusMock).not.toHaveBeenCalled()
    expect(emitEventMock).not.toHaveBeenCalled()
  })

  it('409 invalid_status: already executing', async () => {
    repoGetByIdMock.mockResolvedValueOnce(makeRow({ status: 'executing' }))

    const response = await POST(buildRequest() as any, buildContext(PENDING_ACTION_ID))
    expect(response.status).toBe(409)
    const body = await response.json()
    expect(body.code).toBe('invalid_status')
  })

  it('409 invalid_status: already failed', async () => {
    repoGetByIdMock.mockResolvedValueOnce(makeRow({ status: 'failed' }))

    const response = await POST(buildRequest() as any, buildContext(PENDING_ACTION_ID))
    expect(response.status).toBe(409)
    const body = await response.json()
    expect(body.code).toBe('invalid_status')
  })

  it.each([
    ['a non-UUID string', 'not-a-uuid'],
    ['a 128-character string', 'a'.repeat(128)],
  ])('returns 400 validation_error without querying the database for %s', async (_label, id) => {
    const response = await POST(buildRequest() as any, buildContext(id))

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.code).toBe('validation_error')
    expect(JSON.stringify(body)).not.toContain('invalid input syntax')
    expect(repoGetByIdMock).not.toHaveBeenCalled()
    expect(repoSetStatusMock).not.toHaveBeenCalled()
  })

  it('404 pending_action_not_found for cross-tenant / unknown id', async () => {
    repoGetByIdMock.mockResolvedValueOnce(null)

    const response = await POST(buildRequest() as any, buildContext(MISSING_PENDING_ACTION_ID))
    expect(response.status).toBe(404)
    const body = await response.json()
    expect(body.code).toBe('pending_action_not_found')
    expect(repoSetStatusMock).not.toHaveBeenCalled()
  })

  it('403 forbidden when caller lacks ai_assistant.view', async () => {
    loadAclMock.mockResolvedValueOnce({ features: ['catalog.view'], isSuperAdmin: false })

    const response = await POST(buildRequest() as any, buildContext(PENDING_ACTION_ID))
    expect(response.status).toBe(403)
    const body = await response.json()
    expect(body.code).toBe('forbidden')
    expect(repoGetByIdMock).not.toHaveBeenCalled()
  })

  it('whitespace-only reason becomes empty (no hardcoded English copy)', async () => {
    repoGetByIdMock.mockResolvedValueOnce(makeRow())

    const response = await POST(buildRequest({ reason: '   \t\n  ' }) as any, buildContext(PENDING_ACTION_ID))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.pendingAction.executionResult).toEqual({
      error: { code: 'cancelled_by_user', message: '' },
    })
  })

  it('400 validation_error when reason exceeds 500 characters', async () => {
    const longReason = 'x'.repeat(501)
    const response = await POST(buildRequest({ reason: longReason }) as any, buildContext(PENDING_ACTION_ID))
    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.code).toBe('validation_error')
    expect(repoGetByIdMock).not.toHaveBeenCalled()
  })

  it('400 validation_error when body contains unknown fields', async () => {
    const response = await POST(
      buildRequest({ reason: 'ok', evil: 'payload' }) as any,
      buildContext(PENDING_ACTION_ID),
    )
    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.code).toBe('validation_error')
  })

  it('accepts an empty body (no reason)', async () => {
    repoGetByIdMock.mockResolvedValueOnce(makeRow())

    const response = await POST(buildRequest() as any, buildContext(PENDING_ACTION_ID))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.ok).toBe(true)
    expect(body.pendingAction.executionResult).toEqual({
      error: { code: 'cancelled_by_user', message: '' },
    })
  })

  it('500 cancel_internal_error when the repo throws unexpectedly', async () => {
    const failure = new Error('Mock repository failure')
    repoGetByIdMock.mockRejectedValueOnce(failure)

    const response = await POST(
      buildRequest() as Parameters<typeof POST>[0],
      buildContext(PENDING_ACTION_ID),
    )

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({
      error: 'Failed to cancel pending action.',
      code: 'cancel_internal_error',
    })
    expect(reportAiAssistantError).toHaveBeenCalledWith(failure, 'ai_assistant.pending_action_cancel_failed')
  })

  it.each(['confirmed', 'executing', 'failed'] as const)(
    '409 invalid_status without leaking state-machine text when cancel loses race to %s',
    async (winningStatus) => {
      repoGetByIdMock
        .mockResolvedValueOnce(makeRow({ status: 'pending' }))
        .mockResolvedValueOnce(makeRow({ status: winningStatus }))
        .mockResolvedValueOnce(makeRow({ status: winningStatus }))
      repoSetStatusMock.mockRejectedValueOnce(new AiPendingActionStateError(winningStatus, 'cancelled'))

      const response = await POST(buildRequest() as any, buildContext(PENDING_ACTION_ID))
      expect(response.status).toBe(409)
      const body = await response.json()
      expect(body.code).toBe('invalid_status')
      expect(body.status).toBe(winningStatus)
      expect(body.error).toBe(enTranslations['ai_assistant.chat.mutation_cards.confirmation.invalidStatusBody'])
      expect(body.error).not.toContain('Illegal AiPendingAction')
      expect(body.pendingAction.status).toBe(winningStatus)
      expect(emitEventMock).not.toHaveBeenCalled()
    },
  )

  it('localizes cancellation-race errors for Polish requests (invalid_status, expired, not_found)', async () => {
    requestHeaders.acceptLanguage = 'pl'
    try {
      repoGetByIdMock
        .mockResolvedValueOnce(makeRow({ status: 'pending' }))
        .mockResolvedValueOnce(makeRow({ status: 'confirmed' }))
        .mockResolvedValueOnce(makeRow({ status: 'confirmed' }))
      repoSetStatusMock.mockRejectedValueOnce(new AiPendingActionStateError('confirmed', 'cancelled'))
      const conflictRes = await POST(buildRequest() as any, buildContext(PENDING_ACTION_ID))
      expect(conflictRes.status).toBe(409)
      const conflictBody = await conflictRes.json()
      expect(conflictBody.code).toBe('invalid_status')
      expect(conflictBody.status).toBe('confirmed')
      expect(conflictBody.error).toBe(plTranslations['ai_assistant.chat.mutation_cards.confirmation.invalidStatusBody'])

      repoGetByIdMock
        .mockResolvedValueOnce(makeRow({ status: 'pending' }))
        .mockResolvedValueOnce(makeRow({ status: 'expired' }))
      repoSetStatusMock.mockRejectedValueOnce(new AiPendingActionStateError('expired', 'cancelled'))
      const expiredRes = await POST(buildRequest() as any, buildContext(PENDING_ACTION_ID))
      expect(expiredRes.status).toBe(409)
      const expiredBody = await expiredRes.json()
      expect(expiredBody.code).toBe('expired')
      expect(expiredBody.error).toBe(plTranslations['ai_assistant.pendingActions.errors.expired'])

      repoGetByIdMock
        .mockResolvedValueOnce(makeRow({ status: 'pending' }))
        .mockResolvedValueOnce(null)
      repoSetStatusMock.mockRejectedValueOnce(new AiPendingActionStateError('confirmed', 'cancelled'))
      const missingRes = await POST(buildRequest() as any, buildContext(PENDING_ACTION_ID))
      expect(missingRes.status).toBe(404)
      const missingBody = await missingRes.json()
      expect(missingBody.code).toBe('pending_action_not_found')
      expect(missingBody.error).toBe(plTranslations['ai_assistant.pendingActions.errors.pending_action_not_found'])
    } finally {
      requestHeaders.acceptLanguage = ''
    }
  })

  it('200 cancelled without re-emitting when another cancel wins the race', async () => {
    const cancelledRow = makeRow({
      status: 'cancelled',
      executionResult: { error: { code: 'cancelled_by_user', message: '' } },
    })
    repoGetByIdMock
      .mockResolvedValueOnce(makeRow({ status: 'pending' }))
      .mockResolvedValueOnce(cancelledRow)
    repoSetStatusMock.mockRejectedValueOnce(new AiPendingActionStateError('cancelled', 'cancelled'))

    const response = await POST(buildRequest() as any, buildContext(PENDING_ACTION_ID))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.ok).toBe(true)
    expect(body.pendingAction.status).toBe('cancelled')
    expect(emitEventMock).not.toHaveBeenCalled()
  })

  it('409 expired without re-emitting when expiry wins the race', async () => {
    const expiredRow = makeRow({ status: 'expired' })
    repoGetByIdMock
      .mockResolvedValueOnce(makeRow({ status: 'pending' }))
      .mockResolvedValueOnce(expiredRow)
    repoSetStatusMock.mockRejectedValueOnce(new AiPendingActionStateError('expired', 'cancelled'))

    const response = await POST(buildRequest() as any, buildContext(PENDING_ACTION_ID))
    expect(response.status).toBe(409)
    const body = await response.json()
    expect(body.code).toBe('expired')
    expect(body.pendingAction.status).toBe('expired')
    expect(emitEventMock).not.toHaveBeenCalled()
  })

  it('200 cancelled when an expired-row cancel loses to a concurrent cancel', async () => {
    const expiredSnapshot = makeRow({ expiresAt: new Date('2020-01-01T00:00:00.000Z') })
    const cancelledRow = makeRow({ status: 'cancelled' })
    repoGetByIdMock
      .mockResolvedValueOnce(expiredSnapshot)
      .mockResolvedValueOnce(cancelledRow)
    repoSetStatusMock.mockRejectedValueOnce(new AiPendingActionStateError('cancelled', 'expired'))

    const response = await POST(buildRequest() as any, buildContext(PENDING_ACTION_ID))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.ok).toBe(true)
    expect(body.pendingAction.status).toBe('cancelled')
    expect(emitEventMock).not.toHaveBeenCalled()
  })
})

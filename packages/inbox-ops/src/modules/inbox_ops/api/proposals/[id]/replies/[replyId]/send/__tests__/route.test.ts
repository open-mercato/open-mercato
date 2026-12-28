/** @jest-environment node */

import { POST } from '@open-mercato/inbox-ops/modules/inbox_ops/api/proposals/[id]/replies/[replyId]/send/route'
import { InboxProposal, InboxProposalAction, InboxEmail } from '@open-mercato/inbox-ops/modules/inbox_ops/data/entities'

const mockFindOneWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

const authResult = {
  sub: 'user-1',
  tenantId: 'tenant-1',
  orgId: 'org-1',
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => authResult),
}))

const mockEm = {
  fork: jest.fn(),
  flush: jest.fn(),
  nativeUpdate: jest.fn(),
}

const mockReserveEmailBudget = jest.fn()

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'externalEmailBudget') return { reserve: mockReserveEmailBudget }
    return null
  }),
}

const mockEventBus = { emit: jest.fn() }

const mockResendSend = jest.fn()

jest.mock('resend', () => ({
  Resend: jest.fn().mockImplementation(() => ({
    emails: { send: (...args: unknown[]) => mockResendSend(...args) },
  })),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/lib/eventBus', () => ({
  resolveOptionalEventBus: jest.fn(() => mockEventBus),
}))

const mockEmitInboxOpsEvent = jest.fn()
jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/events', () => ({
  emitInboxOpsEvent: (...args: unknown[]) => mockEmitInboxOpsEvent(...args),
}))

const mockCreateMessageRecordForReply = jest.fn()
jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/lib/messagesIntegration', () => ({
  createMessageRecordForReply: (...args: unknown[]) => mockCreateMessageRecordForReply(...args),
}))

const originalEnv = process.env

function makeRequest() {
  return new Request('http://localhost/api/inbox_ops/proposals/11111111-1111-4111-8111-111111111111/replies/33333333-3333-4333-8333-333333333333/send', {
    method: 'POST',
  })
}

function setupHappyPath() {
  const proposal = {
    id: '11111111-1111-4111-8111-111111111111',
    inboxEmailId: 'email-1',
    isActive: true,
  } as unknown as InboxProposal

  const action = {
    id: '33333333-3333-4333-8333-333333333333',
    proposalId: '11111111-1111-4111-8111-111111111111',
    actionType: 'draft_reply',
    status: 'executed',
    payload: {
      to: 'customer@example.com',
      subject: 'Re: Order inquiry',
      body: 'Thank you for your order.',
    },
    metadata: {},
  } as unknown as InboxProposalAction

  const email = {
    id: 'email-1',
    messageId: '<msg-123@example.com>',
    emailReferences: ['<ref-1@example.com>'],
  } as unknown as InboxEmail

  mockFindOneWithDecryption
    .mockResolvedValueOnce(proposal)
    .mockResolvedValueOnce(action)
    .mockResolvedValueOnce(email)

  return { proposal, action, email }
}

describe('POST /api/inbox_ops/proposals/[id]/replies/[replyId]/send', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockReserveEmailBudget.mockReset().mockResolvedValue(null)
    mockEm.fork.mockReturnValue(mockEm)
    mockEm.flush.mockResolvedValue(undefined)
    mockEm.nativeUpdate.mockResolvedValue(1)
    mockEmitInboxOpsEvent.mockResolvedValue(undefined)
    mockCreateMessageRecordForReply.mockResolvedValue(null)
    process.env = {
      ...originalEnv,
      RESEND_API_KEY: 'test-api-key',
      EMAIL_FROM: 'ops@example.com',
    }
    mockResendSend.mockResolvedValue({ data: { id: 'sent-msg-1' }, error: null })
  })

  afterAll(() => {
    process.env = originalEnv
  })

  it('sends reply and returns sentMessageId', async () => {
    setupHappyPath()

    const response = await POST(makeRequest())
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload.ok).toBe(true)
    expect(payload.sentMessageId).toBe('sent-msg-1')
    expect(mockReserveEmailBudget).toHaveBeenCalledWith({ tenantId: 'tenant-1', userId: 'user-1' }, 'customer@example.com')
    expect(mockResendSend).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'customer@example.com',
        subject: 'Re: Order inquiry',
        text: 'Thank you for your order.',
        headers: expect.objectContaining({
          'In-Reply-To': '<msg-123@example.com>',
          'References': '<ref-1@example.com>',
        }),
      }),
      { idempotencyKey: expect.any(String) },
    )
  })

  it('sends single-line draft headers and preserves the reply body', async () => {
    const { action } = setupHappyPath()
    action.payload = {
      ...action.payload,
      subject: 'Re: Order\r\n\tupdate',
      body: 'Hello,\n\nThank you for your order.',
      inReplyToMessageId: '<message-1@example.com>\n <message-2@example.com>',
      references: ['<first@example.com>\r <second@example.com>', '  ', '<third@example.com>'],
    }

    const response = await POST(makeRequest())

    expect(response.status).toBe(200)
    expect(mockResendSend).toHaveBeenCalledWith(expect.objectContaining({
      subject: 'Re: Order update',
      text: 'Hello,\n\nThank you for your order.',
      headers: {
        'In-Reply-To': '<message-1@example.com> <message-2@example.com>',
        References: '<first@example.com> <second@example.com> <third@example.com>',
      },
    }), { idempotencyKey: expect.any(String) })
    expect(mockCreateMessageRecordForReply).toHaveBeenCalledWith(
      expect.objectContaining({ subject: 'Re: Order update' }),
      'email-1',
      expect.any(Object),
    )
  })

  it('normalizes stored threading headers when the draft omits them', async () => {
    const { email } = setupHappyPath()
    email.messageId = '\r\n <message@example.com>'
    email.emailReferences = ['<first@example.com>\r\n <second@example.com>', '\n']

    const response = await POST(makeRequest())

    expect(response.status).toBe(200)
    expect(mockResendSend).toHaveBeenCalledWith(expect.objectContaining({
      headers: {
        'In-Reply-To': '<message@example.com>',
        References: '<first@example.com> <second@example.com>',
      },
    }), { idempotencyKey: expect.any(String) })
  })

  it('omits empty threading headers', async () => {
    const { email } = setupHappyPath()
    email.messageId = ' \r\n '
    email.emailReferences = [' ', '\n']

    const response = await POST(makeRequest())

    expect(response.status).toBe(200)
    expect(mockResendSend).toHaveBeenCalledTimes(1)
    expect(mockResendSend.mock.calls[0][0]).not.toHaveProperty('headers')
  })

  it('returns 503 when RESEND_API_KEY is not set and messages module unavailable', async () => {
    setupHappyPath()
    delete process.env.RESEND_API_KEY

    const response = await POST(makeRequest())
    const payload = await response.json()

    expect(response.status).toBe(503)
    expect(payload.error).toContain('not configured')
  })

  it('returns 503 when email delivery is disabled and messages module unavailable', async () => {
    setupHappyPath()
    process.env.OM_DISABLE_EMAIL_DELIVERY = 'true'

    const response = await POST(makeRequest())
    const payload = await response.json()

    expect(response.status).toBe(503)
    expect(payload.error).toContain('disabled')

    delete process.env.OM_DISABLE_EMAIL_DELIVERY
  })

  it('returns 404 when proposal not found', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(null)

    const response = await POST(makeRequest())
    const payload = await response.json()

    expect(response.status).toBe(404)
    expect(payload.error).toContain('not found')
  })

  it('returns 404 when reply action not found', async () => {
    const proposal = {
      id: '11111111-1111-4111-8111-111111111111',
      inboxEmailId: 'email-1',
      isActive: true,
    } as unknown as InboxProposal

    mockFindOneWithDecryption
      .mockResolvedValueOnce(proposal)
      .mockResolvedValueOnce(null)

    const response = await POST(makeRequest())
    const payload = await response.json()

    expect(response.status).toBe(404)
    expect(payload.error).toContain('Reply action not found')
  })

  it('returns 409 when action not yet accepted', async () => {
    const proposal = {
      id: '11111111-1111-4111-8111-111111111111',
      inboxEmailId: 'email-1',
      isActive: true,
    } as unknown as InboxProposal

    const action = {
      id: '33333333-3333-4333-8333-333333333333',
      proposalId: '11111111-1111-4111-8111-111111111111',
      actionType: 'draft_reply',
      status: 'pending',
      payload: { to: 'test@test.com', subject: 'Test', body: 'Body' },
    } as unknown as InboxProposalAction

    mockFindOneWithDecryption
      .mockResolvedValueOnce(proposal)
      .mockResolvedValueOnce(action)

    const response = await POST(makeRequest())
    const payload = await response.json()

    expect(response.status).toBe(409)
    expect(payload.error).toContain('must be accepted first')
  })

  it('returns 409 when the reply was already sent (replySentAt set)', async () => {
    const proposal = {
      id: '11111111-1111-4111-8111-111111111111',
      inboxEmailId: 'email-1',
      isActive: true,
    } as unknown as InboxProposal

    const action = {
      id: '33333333-3333-4333-8333-333333333333',
      proposalId: '11111111-1111-4111-8111-111111111111',
      actionType: 'draft_reply',
      status: 'executed',
      payload: { to: 'customer@example.com', subject: 'Re: Order inquiry', body: 'Thank you.' },
      metadata: { replySentAt: '2026-06-07T10:00:00.000Z', sentMessageId: 'sent-msg-prev' },
    } as unknown as InboxProposalAction

    mockFindOneWithDecryption
      .mockResolvedValueOnce(proposal)
      .mockResolvedValueOnce(action)

    const response = await POST(makeRequest())
    const payload = await response.json()

    expect(response.status).toBe(409)
    expect(payload.error).toContain('already been sent')
    expect(mockResendSend).not.toHaveBeenCalled()
    expect(mockEm.flush).not.toHaveBeenCalled()
  })

  it('marks replySentAt after a successful send so a replay is rejected', async () => {
    const { action } = setupHappyPath()

    const first = await POST(makeRequest())
    expect(first.status).toBe(200)
    action.metadata = JSON.parse(mockEm.nativeUpdate.mock.calls[1][2].metadata.params[0])
    expect(action.metadata?.replySentAt).toBeTruthy()

    mockResendSend.mockClear()
    mockFindOneWithDecryption
      .mockResolvedValueOnce({ id: '11111111-1111-4111-8111-111111111111', inboxEmailId: 'email-1', isActive: true } as unknown as InboxProposal)
      .mockResolvedValueOnce(action)

    const second = await POST(makeRequest())
    const secondPayload = await second.json()

    expect(second.status).toBe(409)
    expect(secondPayload.error).toContain('already been sent')
    expect(mockResendSend).not.toHaveBeenCalled()
  })

  it('claims the send before calling Resend so a concurrent request cannot double-send', async () => {
    setupHappyPath()

    const response = await POST(makeRequest())

    expect(response.status).toBe(200)
    expect(mockEm.nativeUpdate).toHaveBeenCalled()
    // The claim must be issued before the external email provider is invoked.
    expect(mockEm.nativeUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      mockReserveEmailBudget.mock.invocationCallOrder[0],
    )
    expect(mockReserveEmailBudget.mock.invocationCallOrder[0]).toBeLessThan(
      mockResendSend.mock.invocationCallOrder[0],
    )
  })

  it('returns 409 without calling Resend when the send is already claimed by a concurrent request', async () => {
    setupHappyPath()
    mockEm.nativeUpdate.mockResolvedValueOnce(0)

    const response = await POST(makeRequest())
    const payload = await response.json()

    expect(response.status).toBe(409)
    expect(payload.error).toContain('already in progress')
    expect(mockReserveEmailBudget).not.toHaveBeenCalled()
    expect(mockResendSend).not.toHaveBeenCalled()
    expect(mockEm.flush).not.toHaveBeenCalled()
  })

  it.each([429, 503])('preserves the budget response %s and leaves the reply unsent and retryable', async (status) => {
    setupHappyPath()
    mockReserveEmailBudget.mockResolvedValueOnce(Response.json(
      { error: 'Email budget denied' },
      { status, headers: { 'Retry-After': '60' } },
    ))

    const response = await POST(makeRequest())

    expect(response.status).toBe(status)
    expect(response.headers.get('Retry-After')).toBe('60')
    expect(mockEm.nativeUpdate).toHaveBeenCalledTimes(2)
    expect(mockEm.flush).not.toHaveBeenCalled()
    expect(mockResendSend).not.toHaveBeenCalled()
  })

  it('refuses delivery if the budget service is not registered', async () => {
    setupHappyPath()
    const resolveService = mockContainer.resolve.getMockImplementation()
    mockContainer.resolve.mockImplementation((name: string) => name === 'externalEmailBudget' ? null : resolveService?.(name) ?? null)

    try {
      const response = await POST(makeRequest())

      expect(response.status).toBe(503)
      expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
      expect(mockResendSend).not.toHaveBeenCalled()
    } finally {
      if (resolveService) mockContainer.resolve.mockImplementation(resolveService)
    }
  })

  it('returns 502 when Resend fails', async () => {
    setupHappyPath()
    mockResendSend.mockResolvedValueOnce({
      data: null,
      error: { statusCode: 401, message: 'Invalid API key' },
    })

    const response = await POST(makeRequest())
    const payload = await response.json()

    expect(response.status).toBe(502)
    expect(payload.error).toContain('Failed to send email')
  })

  it('releases the send claim when Resend fails so the reply can be retried', async () => {
    setupHappyPath()
    mockResendSend.mockResolvedValueOnce({
      data: null,
      error: { statusCode: 401, message: 'Invalid API key' },
    })

    const response = await POST(makeRequest())

    expect(response.status).toBe(502)
    expect(JSON.parse(mockEm.nativeUpdate.mock.calls[1][2].metadata.params[0])).toEqual({})
    expect(mockEm.nativeUpdate).toHaveBeenCalledTimes(2)
  })

  it.each(['throw', 'transport', 'no-id'])('resumes uncertain %s with the original provider key', async (failure) => {
    setupHappyPath()
    if (failure === 'throw') mockResendSend.mockRejectedValueOnce(new Error('interrupted'))
    else mockResendSend.mockResolvedValueOnce({ data: null, error: failure === 'transport' ? { statusCode: null } : null })
    expect((await POST(makeRequest())).status).toBe(502)
    const { action } = setupHappyPath()
    action.metadata = JSON.parse(mockEm.nativeUpdate.mock.calls[1][2].metadata.params[0])
    expect(action.metadata?.replySendUncertainAt).toBeTruthy()
    expect((await POST(makeRequest())).status).toBe(200)
    expect(mockResendSend.mock.calls[1][1].idempotencyKey).toBe(mockResendSend.mock.calls[0][1].idempotencyKey)
  })

  it('reconciles an interrupted acceptance write once the claim expires', async () => {
    setupHappyPath()
    mockEm.nativeUpdate.mockResolvedValueOnce(1).mockRejectedValueOnce(new Error('connection lost'))
    expect((await POST(makeRequest())).status).toBe(500)
    expect(mockCreateMessageRecordForReply).not.toHaveBeenCalled()
    const { action } = setupHappyPath()
    action.metadata = {
      ...JSON.parse(mockEm.nativeUpdate.mock.calls[0][2].metadata.params[0]),
      replySendClaimedAt: new Date(Date.now() - 6 * 60_000).toISOString(),
    }
    expect((await POST(makeRequest())).status).toBe(200)
    expect(mockResendSend.mock.calls[1][1]).toEqual(mockResendSend.mock.calls[0][1])
    expect(mockCreateMessageRecordForReply).toHaveBeenCalledTimes(1)
  })

  it.each(['legacy', 'expired', 'changed'])('blocks %s attempts until manual reconciliation', async (reason) => {
    setupHappyPath()
    mockResendSend.mockRejectedValueOnce(new Error('interrupted'))
    await POST(makeRequest())
    const { action } = setupHappyPath()
    const prior = JSON.parse(mockEm.nativeUpdate.mock.calls[1][2].metadata.params[0])
    if (reason === 'changed') action.payload.body = 'Edited'
    if (reason === 'expired') prior.replySendStartedAt = new Date(Date.now() - 24 * 60 * 60_000).toISOString()
    if (reason === 'legacy') delete prior.replySendKey
    action.metadata = prior
    expect((await POST(makeRequest())).status).toBe(409)
    expect(mockResendSend).toHaveBeenCalledTimes(1)
  })

  it('returns 401 when not authenticated', async () => {
    const { getAuthFromRequest } = jest.requireMock('@open-mercato/shared/lib/auth/server') as {
      getAuthFromRequest: jest.Mock
    }
    getAuthFromRequest.mockResolvedValueOnce(null)

    const response = await POST(makeRequest())
    expect(response.status).toBe(401)
  })

  describe('messages registration', () => {
    it('records the sent reply in messages after external delivery succeeds', async () => {
      setupHappyPath()
      mockCreateMessageRecordForReply.mockResolvedValueOnce({ messageId: 'msg-record-123' })

      const response = await POST(makeRequest())
      const payload = await response.json()

      expect(response.status).toBe(200)
      expect(payload.ok).toBe(true)
      expect(payload.sentMessageId).toBe('sent-msg-1')
      expect(payload.messageRecordId).toBe('msg-record-123')
      expect(mockResendSend).toHaveBeenCalled()
      expect(JSON.parse(mockEm.nativeUpdate.mock.calls[1][2].metadata.params[0])).toMatchObject({
        sentMessageId: 'sent-msg-1',
      })
      expect(mockEm.nativeUpdate.mock.calls[2][2].metadata.params).toEqual(['msg-record-123'])
      expect(mockResendSend.mock.invocationCallOrder[0]).toBeLessThan(
        mockCreateMessageRecordForReply.mock.invocationCallOrder[0],
      )
    })

    it('emits reply.sent event with delivery and message record identifiers', async () => {
      setupHappyPath()
      mockCreateMessageRecordForReply.mockResolvedValueOnce({ messageId: 'msg-record-456' })

      await POST(makeRequest())

      expect(mockEmitInboxOpsEvent).toHaveBeenCalledWith(
        'inbox_ops.reply.sent',
        expect.objectContaining({
          proposalId: '11111111-1111-4111-8111-111111111111',
          actionId: '33333333-3333-4333-8333-333333333333',
          toAddress: 'customer@example.com',
          sentMessageId: 'sent-msg-1',
          messageRecordId: 'msg-record-456',
        }),
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )
    })

    it('calls createMessageRecordForReply with correct arguments', async () => {
      setupHappyPath()
      mockCreateMessageRecordForReply.mockResolvedValueOnce({ messageId: 'msg-123' })

      await POST(makeRequest())

      expect(mockCreateMessageRecordForReply).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'customer@example.com',
          subject: 'Re: Order inquiry',
          body: 'Thank you for your order.',
        }),
        'email-1',
        expect.objectContaining({
          scope: expect.objectContaining({
            tenantId: 'tenant-1',
            organizationId: 'org-1',
            userId: 'user-1',
          }),
        }),
      )
    })

    it('falls back to Resend when messages integration returns null', async () => {
      setupHappyPath()
      mockCreateMessageRecordForReply.mockResolvedValueOnce(null)

      const response = await POST(makeRequest())
      const payload = await response.json()

      expect(response.status).toBe(200)
      expect(payload.ok).toBe(true)
      expect(payload.messageRecordId).toBeUndefined()
      expect(mockResendSend).toHaveBeenCalled()
    })

    it('does not create a message record when external delivery fails', async () => {
      setupHappyPath()
      mockResendSend.mockResolvedValueOnce({
        data: null,
        error: { statusCode: 401, message: 'Invalid API key' },
      })

      const response = await POST(makeRequest())
      const payload = await response.json()

      expect(response.status).toBe(502)
      expect(payload.error).toContain('Failed to send email')
      expect(mockCreateMessageRecordForReply).not.toHaveBeenCalled()
    })
  })
})

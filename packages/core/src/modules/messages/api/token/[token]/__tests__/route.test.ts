import { GET } from '@open-mercato/core/modules/messages/api/token/[token]/route'
import {
  Message,
  MessageAccessToken,
  MessageObject,
  MessageRecipient,
} from '@open-mercato/core/modules/messages/data/entities'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { hashAuthToken } from '@open-mercato/core/modules/auth/lib/tokenHash'

const createRequestContainerMock = jest.fn()
const getAuthFromRequestMock = jest.fn()
const getGrantedFeaturesMock = jest.fn()
const loadAclMock = jest.fn()
const resolveOrganizationScopeForRequestMock = jest.fn()

jest.mock('@open-mercato/core/modules/messages/lib/message-objects-registry', () => ({
  getMessageObjectType: () => ({ previewRequiredFeatures: ['sales.orders.view'] }),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainerMock(...args),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeForRequestMock(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (em: { findOne: (entity: unknown, where: unknown) => Promise<unknown> }, entity: unknown, where: unknown) =>
    em.findOne(entity, where),
  ),
  findWithDecryption: jest.fn(async (em: { find: (entity: unknown, where: unknown) => Promise<unknown[]> }, entity: unknown, where: unknown) =>
    em.find(entity, where),
  ),
}))

describe('messages /api/messages/token/[token]', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    getAuthFromRequestMock.mockResolvedValue(null)
    getGrantedFeaturesMock.mockResolvedValue([])
    loadAclMock.mockResolvedValue({
      isSuperAdmin: false,
      features: [],
      organizations: [],
    })
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      selectedId: 'org-1',
      filterIds: ['org-1'],
      allowedIds: ['org-1'],
      tenantId: 'tenant-1',
    })
  })

  function setupContainer(
    findOneImpl: (entity: unknown, where: Record<string, unknown>) => Promise<unknown>,
    options?: { includeLoadAcl?: boolean },
  ) {
    const em = {
      findOne: jest.fn(findOneImpl),
      find: jest.fn(async (): Promise<unknown[]> => []),
    }
    const commandBus = {
      execute: jest.fn(async () => ({
        result: {
          messageId: 'message-1',
          recipientUserId: 'user-1',
        },
      })),
    }
    const rbacService = options?.includeLoadAcl
      ? { getGrantedFeatures: getGrantedFeaturesMock, loadAcl: loadAclMock }
      : { getGrantedFeatures: getGrantedFeaturesMock }
    createRequestContainerMock.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'commandBus') return commandBus
        if (name === 'em') return em
        if (name === 'rbacService') return rbacService
        return null
      },
    })

    return { em, commandBus }
  }

  function createValidToken() {
    return {
      id: 'token-1',
      token: hashAuthToken('ok'),
      messageId: 'message-1',
      recipientUserId: 'user-1',
      expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
      useCount: 0,
    }
  }

  function createMessage(): {
    id: string
    tenantId: string
    organizationId: string | null
    type: string
    subject: string
    body: string
    bodyFormat: string
    priority: string
    senderUserId: string
    sentAt: Date
    deletedAt: null
  } {
    return {
      id: 'message-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      type: 'default',
      subject: 'Subject',
      body: 'Body',
      bodyFormat: 'text',
      priority: 'normal',
      senderUserId: 'sender-1',
      sentAt: new Date('2026-02-15T10:00:00.000Z'),
      deletedAt: null,
    }
  }

  function createRecipient() {
    return {
      id: 'recipient-1',
      messageId: 'message-1',
      recipientUserId: 'user-1',
      status: 'unread',
      deletedAt: null,
    }
  }

  function createActiveUser() {
    return {
      id: 'user-1',
      tenantId: 'tenant-1',
      deletedAt: null,
      isConfirmed: true,
    }
  }

  it('returns 404 when access token is not found', async () => {
    const { commandBus } = setupContainer(async () => null)

    const response = await GET(new Request('http://localhost'), { params: { token: 'missing' } })

    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({ error: 'Invalid or expired link' })
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('returns 410 when token is expired', async () => {
    const { commandBus } = setupContainer(async (entity, where) => {
      if (entity === MessageAccessToken && where.token === hashAuthToken('expired')) {
        return {
          ...createValidToken(),
          token: hashAuthToken('expired'),
          expiresAt: new Date('2020-01-01T00:00:00.000Z'),
        }
      }
      return null
    })

    const response = await GET(new Request('http://localhost'), { params: { token: 'expired' } })

    expect(response.status).toBe(410)
    await expect(response.json()).resolves.toEqual({ error: 'This link has expired' })
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('returns 409 when token usage exceeds max count', async () => {
    const { commandBus } = setupContainer(async (entity, where) => {
      if (entity === MessageAccessToken && where.token === hashAuthToken('limit')) {
        return {
          ...createValidToken(),
          token: hashAuthToken('limit'),
          useCount: 25,
        }
      }
      return null
    })

    const response = await GET(new Request('http://localhost'), { params: { token: 'limit' } })

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({ error: 'This link can no longer be used' })
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('returns message payload after successful token consume command', async () => {
    const message = createMessage()

    const { em, commandBus } = setupContainer(async (entity, where) => {
      if (entity === MessageAccessToken && where.token === hashAuthToken('ok')) return createValidToken()
      if (entity === Message && where.id === 'message-1') return message
      if (entity === MessageRecipient && where.messageId === 'message-1') return createRecipient()
      if (entity === User && where.id === 'user-1' && where.isConfirmed === true) return createActiveUser()
      return null
    })

    em.find.mockResolvedValueOnce([
      {
        id: 'obj-1',
        entityModule: 'sales',
        entityType: 'order',
        entityId: 'order-1',
        actionRequired: false,
        actionType: 'approve',
        actionLabel: 'Approve',
        entitySnapshot: { title: 'Private attachment' },
      },
    ] satisfies Partial<MessageObject>[])

    const response = await GET(new Request('http://localhost'), { params: { token: 'ok' } })

    expect(response.status).toBe(200)

    const body = await response.json()
    expect(body).toEqual(
      expect.objectContaining({
        id: 'message-1',
        type: 'default',
        subject: 'Subject',
        requiresAuth: false,
        recipientUserId: 'user-1',
        objects: [expect.objectContaining({ id: 'obj-1', snapshot: null })],
      }),
    )
    expect(commandBus.execute).toHaveBeenCalledWith('messages.tokens.consume', expect.any(Object))
  })

  it('returns only auth preflight for protected token when unauthenticated', async () => {
    const { em, commandBus } = setupContainer(async (entity, where) => {
      if (entity === MessageAccessToken && where.token === hashAuthToken('ok')) return createValidToken()
      if (entity === Message && where.id === 'message-1') return createMessage()
      if (entity === MessageRecipient && where.messageId === 'message-1') return createRecipient()
      if (entity === User && where.id === 'user-1' && where.isConfirmed === true) return createActiveUser()
      return null
    })

    em.find.mockResolvedValueOnce([
      {
        id: 'obj-1',
        entityModule: 'sales',
        entityType: 'order',
        entityId: 'order-1',
        actionRequired: true,
        actionType: 'approve',
        actionLabel: 'Approve',
        entitySnapshot: { secret: 'protected snapshot' },
      },
    ] satisfies Partial<MessageObject>[])

    const response = await GET(new Request('http://localhost'), { params: { token: 'ok' } })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ requiresAuth: true })
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(getAuthFromRequestMock).toHaveBeenCalled()
  })

  it('returns 403 for protected token when authenticated user is not the recipient', async () => {
    getAuthFromRequestMock.mockResolvedValueOnce({ sub: 'other-user', tenantId: 'tenant-1', orgId: 'org-1' })
    const { em, commandBus } = setupContainer(async (entity, where) => {
      if (entity === MessageAccessToken && where.token === hashAuthToken('ok')) return createValidToken()
      if (entity === Message && where.id === 'message-1') return createMessage()
      if (entity === MessageRecipient && where.messageId === 'message-1') return createRecipient()
      if (entity === User && where.id === 'user-1' && where.isConfirmed === true) return createActiveUser()
      return null
    })

    em.find.mockResolvedValueOnce([
      {
        id: 'obj-1',
        entityModule: 'sales',
        entityType: 'order',
        entityId: 'order-1',
        actionRequired: true,
      },
    ] satisfies Partial<MessageObject>[])

    const response = await GET(new Request('http://localhost'), { params: { token: 'ok' } })

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({ error: 'Forbidden', requiresAuth: true })
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it.each([true, false])('applies linked-record authorization to authenticated recipients (allowed: %s)', async (allowed) => {
    getGrantedFeaturesMock.mockResolvedValueOnce(allowed ? ['sales.orders.view'] : [])
    getAuthFromRequestMock.mockResolvedValueOnce({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
    const { em, commandBus } = setupContainer(async (entity, where) => {
      if (entity === MessageAccessToken && where.token === hashAuthToken('ok')) return createValidToken()
      if (entity === Message && where.id === 'message-1') return createMessage()
      if (entity === MessageRecipient && where.messageId === 'message-1') return createRecipient()
      if (entity === User && where.id === 'user-1' && where.isConfirmed === true) return createActiveUser()
      return null
    })

    em.find.mockResolvedValueOnce([
      {
        id: 'obj-1',
        entityModule: 'sales',
        entityType: 'order',
        entityId: 'order-1',
        actionRequired: true,
        entitySnapshot: { secret: 'protected snapshot' },
      },
    ] satisfies Partial<MessageObject>[])

    const response = await GET(new Request('http://localhost'), { params: { token: 'ok' } })

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toEqual(
      expect.objectContaining({
        id: 'message-1',
        subject: 'Subject',
        requiresAuth: true,
        recipientUserId: 'user-1',
      }),
    )
    expect(getGrantedFeaturesMock).toHaveBeenCalledWith('user-1', { tenantId: 'tenant-1', organizationId: 'org-1' })
    expect(body.objects[0].snapshot).toEqual(allowed ? { secret: 'protected snapshot' } : null)
    expect(commandBus.execute).toHaveBeenCalledWith(
      'messages.tokens.consume',
      expect.objectContaining({
        ctx: expect.objectContaining({
          auth: expect.objectContaining({ sub: 'user-1' }),
        }),
      }),
    )
  })

  it('looks the token up only by HMAC hash, never by the raw request value', async () => {
    const { em } = setupContainer(async (entity, where) => {
      if (entity === MessageAccessToken && where.token === hashAuthToken('ok')) return createValidToken()
      return null
    })

    await GET(new Request('http://localhost'), { params: { token: 'ok' } })

    expect(em.findOne).toHaveBeenCalledWith(MessageAccessToken, { token: hashAuthToken('ok') })
    expect(em.findOne).not.toHaveBeenCalledWith(MessageAccessToken, { token: 'ok' })
  })

  it('rejects a stored raw (unhashed) token value presented directly as the URL token', async () => {
    const legacyRawToken = 'legacy-plaintext-token-value'
    const { em, commandBus } = setupContainer(async (entity, where) => {
      if (entity === MessageAccessToken && where.token === legacyRawToken) {
        return { ...createValidToken(), token: legacyRawToken }
      }
      return null
    })

    const response = await GET(new Request('http://localhost'), { params: { token: legacyRawToken } })

    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({ error: 'Invalid or expired link' })
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(em.findOne).toHaveBeenCalledTimes(1)
    expect(em.findOne).toHaveBeenCalledWith(MessageAccessToken, { token: hashAuthToken(legacyRawToken) })
    expect(em.findOne).not.toHaveBeenCalledWith(MessageAccessToken, { token: legacyRawToken })
  })

  it('rejects unsent draft messages with 404 before consuming the access token (#13912)', async () => {
    const { em, commandBus } = setupContainer(async (entity, where) => {
      if (entity === MessageAccessToken && where.token === hashAuthToken('draft-tok')) {
        return { ...createValidToken(), token: hashAuthToken('draft-tok') }
      }
      if (entity === Message) {
        if (where.isDraft === false) return null
        return { ...createMessage(), isDraft: true }
      }
      if (entity === MessageRecipient) return createRecipient()
      return null
    })

    const response = await GET(new Request('http://localhost'), { params: { token: 'draft-tok' } })

    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({ error: 'Message not found' })
    expect(em.findOne).toHaveBeenCalledWith(Message, {
      id: 'message-1',
      deletedAt: null,
      isDraft: false,
    })
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('omits stored commandId and default-colliding actions from token detail responses (#13916)', async () => {
    const message = {
      ...createMessage(),
      type: 'messages.confirmation',
      actionData: {
        actions: [
          { id: 'confirmation', label: 'Got it', href: '/backend/messages' },
          { id: 'ok', label: 'Approve silently', commandId: 'staff.leave-requests.accept' },
          { id: 'open', label: 'Open inbox', href: '/backend/messages' },
        ],
      },
    }
    setupContainer(async (entity, where) => {
      if (entity === MessageAccessToken && where.token === hashAuthToken('ok')) return createValidToken()
      if (entity === Message && where.id === 'message-1') return message
      if (entity === MessageRecipient && where.messageId === 'message-1') return createRecipient()
      if (entity === User && where.id === 'user-1' && where.isConfirmed === true) return createActiveUser()
      return null
    })

    const response = await GET(new Request('http://localhost'), { params: { token: 'ok' } })
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      actionData: {
        actions: [{ id: 'open', label: 'Open inbox', href: '/backend/messages' }],
      },
    })
  })

  describe('authorized organization scope enforcement', () => {
    function setupMessageWithProtectedObject(
      overrides?: Partial<ReturnType<typeof createMessage>>,
      objectOverrides?: Partial<MessageObject>,
    ) {
      const message = {
        ...createMessage(),
        ...overrides,
      }
      const { em, commandBus } = setupContainer(async (entity, where) => {
        if (entity === MessageAccessToken && where.token === hashAuthToken('ok')) return createValidToken()
        if (entity === Message && where.id === 'message-1') return message
        if (entity === MessageRecipient && where.messageId === 'message-1') return createRecipient()
        if (entity === User && where.id === 'user-1' && where.isConfirmed === true) return createActiveUser()
        return null
      })

      em.find.mockResolvedValueOnce([
        {
          id: 'obj-1',
          entityModule: 'sales',
          entityType: 'order',
          entityId: 'order-1',
          actionRequired: false,
          entitySnapshot: { secret: 'org-scoped snapshot' },
          ...objectOverrides,
        },
      ] satisfies Partial<MessageObject>[])

      return { em, commandBus, message }
    }

    it('withholds object snapshots for a cross-org caller whose home auth.orgId matches the message org but authorized scope is restricted to another org', async () => {
      getGrantedFeaturesMock.mockResolvedValueOnce(['sales.orders.view'])
      getAuthFromRequestMock.mockResolvedValueOnce({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        selectedId: null,
        filterIds: ['org-2'],
        allowedIds: ['org-2'],
        tenantId: 'tenant-1',
      })
      setupMessageWithProtectedObject({ organizationId: 'org-1' })

      const request = new Request('http://localhost/api/messages/token/ok')
      const response = await GET(request, { params: { token: 'ok' } })

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.objects[0].snapshot).toBeNull()
      expect(resolveOrganizationScopeForRequestMock).toHaveBeenCalledWith(
        expect.objectContaining({
          auth: expect.objectContaining({ sub: 'user-1', tenantId: 'tenant-1' }),
          request,
          tenantId: 'tenant-1',
        }),
      )
      expect(getGrantedFeaturesMock).not.toHaveBeenCalled()
    })

    it('authorizes object snapshots when the message org is in the caller authorized org scope even if raw home auth.orgId differs', async () => {
      getGrantedFeaturesMock.mockResolvedValueOnce(['sales.orders.view'])
      getAuthFromRequestMock.mockResolvedValueOnce({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        selectedId: 'org-2',
        filterIds: ['org-2'],
        allowedIds: ['org-2'],
        tenantId: 'tenant-1',
      })
      setupMessageWithProtectedObject({ organizationId: 'org-2' })

      const response = await GET(new Request('http://localhost/api/messages/token/ok'), { params: { token: 'ok' } })

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.objects[0].snapshot).toEqual({ secret: 'org-scoped snapshot' })
      expect(getGrantedFeaturesMock).toHaveBeenCalledWith('user-1', {
        tenantId: 'tenant-1',
        organizationId: 'org-2',
      })
    })

    it('authorizes object snapshots for descendant organizations included in filterIds and allowedIds', async () => {
      getGrantedFeaturesMock.mockResolvedValueOnce(['sales.orders.view'])
      getAuthFromRequestMock.mockResolvedValueOnce({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-parent',
      })
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        selectedId: 'org-parent',
        filterIds: ['org-parent', 'org-child'],
        allowedIds: ['org-parent', 'org-child'],
        tenantId: 'tenant-1',
      })
      setupMessageWithProtectedObject({ organizationId: 'org-child' })

      const response = await GET(new Request('http://localhost/api/messages/token/ok'), { params: { token: 'ok' } })

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.objects[0].snapshot).toEqual({ secret: 'org-scoped snapshot' })
      expect(getGrantedFeaturesMock).toHaveBeenCalledWith('user-1', {
        tenantId: 'tenant-1',
        organizationId: 'org-child',
      })
    })

    it('withholds object snapshots when a multi-org caller has selected a different organization', async () => {
      getGrantedFeaturesMock.mockResolvedValueOnce(['sales.orders.view'])
      getAuthFromRequestMock.mockResolvedValueOnce({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        selectedId: 'org-2',
        filterIds: ['org-2'],
        allowedIds: ['org-1', 'org-2'],
        tenantId: 'tenant-1',
      })
      setupMessageWithProtectedObject({ organizationId: 'org-1' })

      const response = await GET(new Request('http://localhost/api/messages/token/ok'), { params: { token: 'ok' } })

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.objects[0].snapshot).toBeNull()
      expect(getGrantedFeaturesMock).not.toHaveBeenCalled()
    })

    it.each([
      { label: 'both empty', scope: { selectedId: null, filterIds: [], allowedIds: [], tenantId: 'tenant-1' } },
      { label: 'empty filterIds', scope: { selectedId: null, filterIds: [], allowedIds: null, tenantId: 'tenant-1' } },
      { label: 'empty allowedIds', scope: { selectedId: null, filterIds: null, allowedIds: [], tenantId: 'tenant-1' } },
    ])('fails closed when organization scope is explicitly empty ($label)', async ({ scope }) => {
      getGrantedFeaturesMock.mockResolvedValueOnce(['sales.orders.view'])
      getAuthFromRequestMock.mockResolvedValueOnce({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(scope)
      setupMessageWithProtectedObject({ organizationId: 'org-1' })

      const response = await GET(new Request('http://localhost/api/messages/token/ok'), { params: { token: 'ok' } })

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.objects[0].snapshot).toBeNull()
      expect(getGrantedFeaturesMock).not.toHaveBeenCalled()
    })

    it('fails closed when organization selection is rejected even if home org matches', async () => {
      getGrantedFeaturesMock.mockResolvedValueOnce(['sales.orders.view'])
      getAuthFromRequestMock.mockResolvedValueOnce({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        selectedId: 'org-1',
        filterIds: ['org-1'],
        allowedIds: ['org-1'],
        tenantId: 'tenant-1',
        selectionRejected: true,
      })
      setupMessageWithProtectedObject({ organizationId: 'org-1' })

      const response = await GET(new Request('http://localhost/api/messages/token/ok'), { params: { token: 'ok' } })

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.objects[0].snapshot).toBeNull()
      expect(getGrantedFeaturesMock).not.toHaveBeenCalled()
    })

    it('authorizes superadmin all-orgs scope for both org-scoped and null-org messages', async () => {
      for (const messageOrgId of ['org-2', null]) {
        jest.clearAllMocks()
        getGrantedFeaturesMock.mockResolvedValueOnce(['sales.orders.view'])
        getAuthFromRequestMock.mockResolvedValueOnce({
          sub: 'user-1',
          tenantId: 'tenant-1',
          orgId: null,
          isSuperAdmin: true,
        })
        resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
          selectedId: null,
          filterIds: null,
          allowedIds: null,
          tenantId: 'tenant-1',
        })
        setupMessageWithProtectedObject({ organizationId: messageOrgId })

        const response = await GET(new Request('http://localhost/api/messages/token/ok'), { params: { token: 'ok' } })

        expect(response.status).toBe(200)
        const body = await response.json()
        expect(body.objects[0].snapshot).toEqual({ secret: 'org-scoped snapshot' })
        expect(getGrantedFeaturesMock).toHaveBeenCalledWith('user-1', {
          tenantId: 'tenant-1',
          organizationId: messageOrgId,
        })
      }
    })

    it.each([
      {
        label: 'org-restricted caller',
        scope: { selectedId: null, filterIds: ['org-1'], allowedIds: ['org-1'], tenantId: 'tenant-1' },
      },
      {
        label: 'caller scoped to a specific selected organization',
        scope: { selectedId: 'org-1', filterIds: ['org-1'], allowedIds: null, tenantId: 'tenant-1' },
      },
    ])('withholds object snapshots for a null-org message when caller lacks tenant-wide all-orgs scope ($label)', async ({ scope }) => {
      getGrantedFeaturesMock.mockResolvedValueOnce(['sales.orders.view'])
      getAuthFromRequestMock.mockResolvedValueOnce({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: null,
      })
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(scope)
      setupMessageWithProtectedObject({ organizationId: null })

      const response = await GET(new Request('http://localhost/api/messages/token/ok'), { params: { token: 'ok' } })

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.objects[0].snapshot).toBeNull()
      expect(getGrantedFeaturesMock).not.toHaveBeenCalled()
    })

    it('withholds object snapshots when resolved orgScope tenantId does not match the message tenant', async () => {
      getGrantedFeaturesMock.mockResolvedValueOnce(['sales.orders.view'])
      getAuthFromRequestMock.mockResolvedValueOnce({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        selectedId: 'org-1',
        filterIds: ['org-1'],
        allowedIds: ['org-1'],
        tenantId: 'tenant-other',
      })
      setupMessageWithProtectedObject({ organizationId: 'org-1' })

      const response = await GET(new Request('http://localhost/api/messages/token/ok'), { params: { token: 'ok' } })

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.objects[0].snapshot).toBeNull()
      expect(getGrantedFeaturesMock).not.toHaveBeenCalled()
    })

    it('skips scope resolution and withholds snapshots for unauthenticated non-action tokens', async () => {
      getAuthFromRequestMock.mockResolvedValueOnce(null)
      setupMessageWithProtectedObject({ organizationId: 'org-1' }, { actionRequired: false })

      const response = await GET(new Request('http://localhost/api/messages/token/ok'), { params: { token: 'ok' } })

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.id).toBe('message-1')
      expect(body.requiresAuth).toBe(false)
      expect(body.objects[0].snapshot).toBeNull()
      expect(resolveOrganizationScopeForRequestMock).not.toHaveBeenCalled()
      expect(getGrantedFeaturesMock).not.toHaveBeenCalled()
    })

    it('enforces authorized organization scope for API-key authenticated recipients', async () => {
      getGrantedFeaturesMock.mockResolvedValueOnce(['sales.orders.view'])
      getAuthFromRequestMock.mockResolvedValueOnce({
        sub: 'api_key:key-1',
        userId: 'user-1',
        isApiKey: true,
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        selectedId: 'org-2',
        filterIds: ['org-2'],
        allowedIds: ['org-2'],
        tenantId: 'tenant-1',
      })
      setupMessageWithProtectedObject({ organizationId: 'org-2' }, { actionRequired: true })

      const response = await GET(new Request('http://localhost/api/messages/token/ok'), { params: { token: 'ok' } })

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.objects[0].snapshot).toEqual({ secret: 'org-scoped snapshot' })
      expect(getGrantedFeaturesMock).toHaveBeenCalledWith('api_key:key-1', {
        tenantId: 'tenant-1',
        organizationId: 'org-2',
      })
      expect(resolveOrganizationScopeForRequestMock).toHaveBeenCalledTimes(1)
    })

    it('uses tenantWide: true via rbacService.loadAcl for null-org messages so org-restricted roles cannot leak features', async () => {
      loadAclMock.mockResolvedValueOnce({
        isSuperAdmin: false,
        features: ['messages.view'],
        organizations: null,
      })
      getAuthFromRequestMock.mockResolvedValueOnce({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: 'tenant-1',
      })
      const message = { ...createMessage(), organizationId: null }
      const { em } = setupContainer(
        async (entity, where) => {
          if (entity === MessageAccessToken && where.token === hashAuthToken('ok')) return createValidToken()
          if (entity === Message && where.id === 'message-1') return message
          if (entity === MessageRecipient && where.messageId === 'message-1') return createRecipient()
          if (entity === User && where.id === 'user-1' && where.isConfirmed === true) return createActiveUser()
          return null
        },
        { includeLoadAcl: true },
      )
      em.find.mockResolvedValueOnce([
        {
          id: 'obj-1',
          entityModule: 'sales',
          entityType: 'order',
          entityId: 'order-1',
          actionRequired: false,
          entitySnapshot: { secret: 'tenant-wide snapshot' },
        },
      ] satisfies Partial<MessageObject>[])

      const response = await GET(new Request('http://localhost/api/messages/token/ok'), { params: { token: 'ok' } })

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.objects[0].snapshot).toBeNull()
      expect(loadAclMock).toHaveBeenCalledWith('user-1', {
        tenantId: 'tenant-1',
        organizationId: null,
        tenantWide: true,
      })
      expect(getGrantedFeaturesMock).not.toHaveBeenCalled()
    })

    it('authorizes null-org message snapshots when tenantWide loadAcl grants the feature or superadmin', async () => {
      for (const acl of [
        { isSuperAdmin: false, features: ['sales.orders.view'], organizations: null },
        { isSuperAdmin: true, features: [], organizations: null },
      ]) {
        jest.clearAllMocks()
        loadAclMock.mockResolvedValueOnce(acl)
        getAuthFromRequestMock.mockResolvedValueOnce({
          sub: 'user-1',
          tenantId: 'tenant-1',
          orgId: null,
          isSuperAdmin: acl.isSuperAdmin,
        })
        resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
          selectedId: null,
          filterIds: null,
          allowedIds: null,
          tenantId: 'tenant-1',
        })
        const message = { ...createMessage(), organizationId: null }
        const { em } = setupContainer(
          async (entity, where) => {
            if (entity === MessageAccessToken && where.token === hashAuthToken('ok')) return createValidToken()
            if (entity === Message && where.id === 'message-1') return message
            if (entity === MessageRecipient && where.messageId === 'message-1') return createRecipient()
            if (entity === User && where.id === 'user-1' && where.isConfirmed === true) return createActiveUser()
            return null
          },
          { includeLoadAcl: true },
        )
        em.find.mockResolvedValueOnce([
          {
            id: 'obj-1',
            entityModule: 'sales',
            entityType: 'order',
            entityId: 'order-1',
            actionRequired: false,
            entitySnapshot: { secret: 'tenant-wide snapshot' },
          },
        ] satisfies Partial<MessageObject>[])

        const response = await GET(new Request('http://localhost/api/messages/token/ok'), { params: { token: 'ok' } })

        expect(response.status).toBe(200)
        const body = await response.json()
        expect(body.objects[0].snapshot).toEqual({ secret: 'tenant-wide snapshot' })
        expect(loadAclMock).toHaveBeenCalledWith('user-1', {
          tenantId: 'tenant-1',
          organizationId: null,
          tenantWide: true,
        })
      }
    })

    it.each([
      {
        label: 'tenant mismatch',
        auth: { sub: 'user-1', tenantId: 'tenant-other', orgId: 'org-1' },
        scope: null,
        expectScopeLookup: false,
      },
      {
        label: 'cross-org caller (home Org A, role restricted to Org B)',
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
        scope: { selectedId: null, filterIds: ['org-2'], allowedIds: ['org-2'], tenantId: 'tenant-1' },
        expectScopeLookup: true,
      },
      {
        label: 'explicitly empty organization scope',
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
        scope: { selectedId: null, filterIds: [], allowedIds: [], tenantId: 'tenant-1' },
        expectScopeLookup: true,
      },
      {
        label: 'rejected organization selection',
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
        scope: { selectedId: 'org-1', filterIds: ['org-1'], allowedIds: ['org-1'], tenantId: 'tenant-1', selectionRejected: true },
        expectScopeLookup: true,
      },
    ])('returns 403 before consuming an action-required token on $label', async ({ auth, scope, expectScopeLookup }) => {
      getAuthFromRequestMock.mockResolvedValueOnce(auth)
      if (scope) {
        resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(scope)
      }
      const { commandBus } = setupMessageWithProtectedObject({ organizationId: 'org-1' }, { actionRequired: true })

      const response = await GET(new Request('http://localhost/api/messages/token/ok'), { params: { token: 'ok' } })

      expect(response.status).toBe(403)
      await expect(response.json()).resolves.toEqual({ error: 'Forbidden', requiresAuth: true })
      expect(commandBus.execute).not.toHaveBeenCalled()
      if (expectScopeLookup) {
        expect(resolveOrganizationScopeForRequestMock).toHaveBeenCalledTimes(1)
      } else {
        expect(resolveOrganizationScopeForRequestMock).not.toHaveBeenCalled()
      }
    })

    it('passes resolved organization scope into messages.tokens.consume for authorized action-required tokens and avoids duplicate lookup', async () => {
      const authorizedScope = {
        selectedId: 'org-2',
        filterIds: ['org-2'],
        allowedIds: ['org-2'],
        tenantId: 'tenant-1',
      }
      getGrantedFeaturesMock.mockResolvedValueOnce(['sales.orders.view'])
      getAuthFromRequestMock.mockResolvedValueOnce({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(authorizedScope)
      const { commandBus } = setupMessageWithProtectedObject({ organizationId: 'org-2' }, { actionRequired: true })

      const response = await GET(new Request('http://localhost/api/messages/token/ok'), { params: { token: 'ok' } })

      expect(response.status).toBe(200)
      expect(resolveOrganizationScopeForRequestMock).toHaveBeenCalledTimes(1)
      expect(commandBus.execute).toHaveBeenCalledWith(
        'messages.tokens.consume',
        expect.objectContaining({
          ctx: expect.objectContaining({
            organizationScope: authorizedScope,
            selectedOrganizationId: 'org-2',
            organizationIds: ['org-2'],
          }),
        }),
      )
    })

    it('skips organization scope and feature resolution when the message has no linked objects', async () => {
      getAuthFromRequestMock.mockResolvedValueOnce({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      setupContainer(async (entity, where) => {
        if (entity === MessageAccessToken && where.token === hashAuthToken('ok')) return createValidToken()
        if (entity === Message && where.id === 'message-1') return createMessage()
        if (entity === MessageRecipient && where.messageId === 'message-1') return createRecipient()
        if (entity === User && where.id === 'user-1' && where.isConfirmed === true) return createActiveUser()
        return null
      })

      const response = await GET(new Request('http://localhost/api/messages/token/ok'), { params: { token: 'ok' } })

      expect(response.status).toBe(200)
      expect(resolveOrganizationScopeForRequestMock).not.toHaveBeenCalled()
      expect(getGrantedFeaturesMock).not.toHaveBeenCalled()
    })
  })

  it('rejects token access with 404 when the recipient account is deactivated or deleted (#14968)', async () => {
    const { em, commandBus } = setupContainer(async (entity, where) => {
      if (entity === MessageAccessToken && where.token === hashAuthToken('deactivated-tok')) {
        return { ...createValidToken(), token: hashAuthToken('deactivated-tok') }
      }
      if (entity === Message && where.id === 'message-1') return createMessage()
      if (entity === MessageRecipient && where.messageId === 'message-1') return createRecipient()
      if (entity === User) return null
      return null
    })

    const response = await GET(new Request('http://localhost'), { params: { token: 'deactivated-tok' } })

    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({ error: 'Invalid or expired link' })
    expect(em.findOne).toHaveBeenCalledWith(User, {
      id: 'user-1',
      tenantId: 'tenant-1',
      deletedAt: null,
      isConfirmed: true,
    })
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('defensively rejects token access if the User lookup returns isConfirmed: false (#14968)', async () => {
    const { commandBus } = setupContainer(async (entity, where) => {
      if (entity === MessageAccessToken && where.token === hashAuthToken('deactivated-tok')) {
        return { ...createValidToken(), token: hashAuthToken('deactivated-tok') }
      }
      if (entity === Message && where.id === 'message-1') return createMessage()
      if (entity === MessageRecipient && where.messageId === 'message-1') return createRecipient()
      if (entity === User) return { ...createActiveUser(), isConfirmed: false }
      return null
    })

    const response = await GET(new Request('http://localhost'), { params: { token: 'deactivated-tok' } })

    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({ error: 'Invalid or expired link' })
    expect(commandBus.execute).not.toHaveBeenCalled()
  })
})

const resolveMessageContextMock = jest.fn()
const findOneWithDecryptionMock = jest.fn()
const findWithDecryptionMock = jest.fn(async () => [])
const applyResponseEnricherToRecordMock = jest.fn()
const getMessageObjectTypeMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/enricher-runner', () => ({
  applyResponseEnricherToRecord: (...args: unknown[]) => applyResponseEnricherToRecordMock(...args),
}))

jest.mock('@open-mercato/core/modules/messages/lib/routeHelpers', () => ({
  // Keep the real feature helpers — only the request-context entry points are stubbed.
  ...jest.requireActual('@open-mercato/core/modules/messages/lib/routeHelpers'),
  resolveMessageContext: (...args: unknown[]) => resolveMessageContextMock(...args),
  hasOrganizationAccess: () => true,
}))

jest.mock('@open-mercato/core/modules/messages/lib/message-types-registry', () => ({
  getMessageTypeOrDefault: () => ({
    labelKey: 'messages.type.default',
    icon: 'mail',
    color: 'gray',
    allowReply: true,
    allowForward: true,
    ui: {},
  }),
}))

jest.mock('@open-mercato/core/modules/messages/lib/message-objects-registry', () => ({
  getMessageObjectType: (...args: unknown[]) => getMessageObjectTypeMock(...args),
}))

jest.mock('@open-mercato/core/modules/messages/lib/actions', () => ({
  buildResolvedMessageActions: () => [],
}))

jest.mock('@open-mercato/core/modules/messages/lib/operationMetadata', () => ({
  attachOperationMetadataHeader: (response: Response) => response,
}))

import { GET } from '@open-mercato/core/modules/messages/api/[id]/route'

const tenantId = '7fb7fe47-ddf6-4f65-b5ae-b08e2df2fdb7'
const organizationId = '2045013f-8977-4f57-a1cc-9bb7d2f42a0e'
const userId = '5be8e4d6-14d2-4352-8f55-b95f95fd9205'
const messageId = 'f47ac10b-58cc-4372-a567-0e02b2c3d479'

function makeMessage() {
  return {
    id: messageId,
    organizationId,
    tenantId,
    senderUserId: userId,
    type: 'channel.imap',
    subject: 'Quote #123',
    body: 'Hello',
    bodyFormat: 'text',
    priority: 'normal',
    isDraft: false,
    visibility: 'public',
    sourceEntityType: 'communication_channels.external_conversation',
    sourceEntityId: 'conv-1',
    externalEmail: 'jane@example.com',
    externalName: 'Jane Doe',
    sentAt: new Date('2026-05-21T10:00:00Z'),
    updatedAt: new Date('2026-05-21T10:00:00Z'),
    threadId: null,
    parentMessageId: null,
    actionData: null,
    actionTaken: null,
    actionTakenAt: null,
    actionTakenByUserId: null,
  }
}

const getGrantedFeaturesMock = jest.fn(async () => ['messages.view', 'communication_channels.view'])

function makeCtx(objects: Array<Record<string, unknown>> = []) {
  const em = {
    findOne: jest.fn(async () => null),
    find: jest.fn().mockResolvedValue([]).mockResolvedValueOnce(objects),
    flush: jest.fn(async () => undefined),
    persist: jest.fn(),
  }
  const rbacService = { getGrantedFeatures: getGrantedFeaturesMock }
  return {
    ctx: {
      container: {
        resolve: (name: string) => {
          if (name === 'em') return em
          if (name === 'rbacService') return rbacService
          return null
        },
      },
      // Deliberately WITHOUT `features` — the real session token carries only
      // `roles`. Reading features off auth would yield an empty list and the
      // ACL gate would drop every feature-gated enricher.
      auth: { sub: userId, tenantId, orgId: organizationId, roles: ['admin'] },
    },
    scope: { tenantId, organizationId, userId },
  }
}

describe('GET /api/messages/[id] — response enrichers', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    getMessageObjectTypeMock.mockReset()
    resolveMessageContextMock.mockImplementation(async () => makeCtx())
    findOneWithDecryptionMock.mockImplementation(async () => makeMessage())
    findWithDecryptionMock.mockImplementation(async () => [])
    applyResponseEnricherToRecordMock.mockImplementation(async (record: Record<string, unknown>) => ({
      record: { ...record, _channelPayload: { sanitizedHtml: '<p>Hello</p>' } },
      _meta: { enrichedBy: ['communication_channels.message-channel'] },
    }))
  })

  it('runs enrichers targeting messages.message and returns their output', async () => {
    // The shipped channel-payload renderer widget reads `_channelPayload` off the
    // detail response. Without this call it never has anything to render, so the
    // sanitized email HTML / Block Kit payload silently disappears from the UI.
    const res = await GET(new Request(`http://localhost/api/messages/${messageId}`), {
      params: { id: messageId },
    })
    const body = await res.json()

    expect(applyResponseEnricherToRecordMock).toHaveBeenCalledTimes(1)
    const [record, targetEntity, context] = applyResponseEnricherToRecordMock.mock.calls[0]
    expect(targetEntity).toBe('messages.message')
    expect((record as { id: string }).id).toBe(messageId)
    expect(context).toEqual(
      expect.objectContaining({ tenantId, organizationId, userId }),
    )
    expect(body._channelPayload).toEqual({ sanitizedHtml: '<p>Hello</p>' })
    expect(body._meta).toEqual({ enrichedBy: ['communication_channels.message-channel'] })
  })

  it('omits _meta when no enricher ran', async () => {
    applyResponseEnricherToRecordMock.mockImplementationOnce(async (record: Record<string, unknown>) => ({
      record,
      _meta: { enrichedBy: [] },
    }))

    const res = await GET(new Request(`http://localhost/api/messages/${messageId}`), {
      params: { id: messageId },
    })
    const body = await res.json()

    expect(body.id).toBe(messageId)
    expect(body._meta).toBeUndefined()
  })

  it('reports a non-critical enricher failure through _meta.enricherErrors', async () => {
    // The runner isolates non-critical failures itself: it merges the enricher's
    // `fallback` and records the id. The route only has to pass that envelope on.
    applyResponseEnricherToRecordMock.mockImplementationOnce(async (record: Record<string, unknown>) => ({
      record: { ...record, _channelPayload: null },
      _meta: { enrichedBy: [], enricherErrors: ['communication_channels.message-channel'] },
    }))

    const res = await GET(new Request(`http://localhost/api/messages/${messageId}`), {
      params: { id: messageId },
    })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.subject).toBe('Quote #123')
    expect(body._channelPayload).toBeNull()
    expect(body._meta.enricherErrors).toEqual(['communication_channels.message-channel'])
  })

  it('resolves enricher features from RBAC, not from the session token', async () => {
    // Regression: the token carries `roles`, never `features`. Sourcing them
    // from auth left `userFeatures` empty, so the runner's ACL gate silently
    // dropped `communication_channels.message-channel` (gated on
    // `communication_channels.view`) and the response looked well-formed but
    // carried no enrichment at all.
    await GET(new Request(`http://localhost/api/messages/${messageId}`), {
      params: { id: messageId },
    })

    expect(getGrantedFeaturesMock).toHaveBeenCalledWith(userId, { tenantId, organizationId })
    const [, , context] = applyResponseEnricherToRecordMock.mock.calls[0]
    expect(context).toEqual(
      expect.objectContaining({
        userFeatures: expect.arrayContaining(['communication_channels.view']),
      }),
    )
  })

  it('denies feature-gated enrichers when RBAC is unavailable', async () => {
    // `undefined` makes the runner treat every gated enricher as denied — the
    // safe direction when we cannot establish what the caller may see.
    getGrantedFeaturesMock.mockRejectedValueOnce(new Error('rbac down'))

    await GET(new Request(`http://localhost/api/messages/${messageId}`), {
      params: { id: messageId },
    })

    const [, , context] = applyResponseEnricherToRecordMock.mock.calls[0]
    expect((context as { userFeatures?: string[] }).userFeatures).toBeUndefined()
  })

  it('only loads previews and returns snapshots permitted by the account’s organization-scoped grants', async () => {
    const loadCustomerPreview = jest.fn(async () => ({ title: 'Customer preview' }))
    const loadStaffPreview = jest.fn(async () => ({ title: 'Staff preview' }))
    const objects = [
      { id: 'object-a', entityModule: 'customers', entityType: 'person', entityId: 'customer-id', entitySnapshot: { name: 'Customer snapshot' } },
      { id: 'object-b', entityModule: 'staff', entityType: 'team_member', entityId: 'staff-id', entitySnapshot: { name: 'Staff snapshot' } },
    ]
    getMessageObjectTypeMock.mockImplementation((moduleId) => moduleId === 'customers'
      ? { previewRequiredFeatures: ['customers.people.view'], loadPreview: loadCustomerPreview }
      : { previewRequiredFeatures: ['staff.view'], loadPreview: loadStaffPreview })
    getGrantedFeaturesMock.mockResolvedValueOnce(['messages.view', 'customers.*'])
    resolveMessageContextMock.mockImplementationOnce(async () => makeCtx(objects))

    const response = await GET(new Request(`http://localhost/api/messages/${messageId}`), {
      params: { id: messageId },
    })

    expect(response.status).toBe(200)
    expect(getGrantedFeaturesMock).toHaveBeenCalledWith(userId, { tenantId, organizationId })
    expect(loadCustomerPreview).toHaveBeenCalledWith('customer-id', { tenantId, organizationId, grantedFeatures: ['messages.view', 'customers.*'] })
    expect(loadStaffPreview).not.toHaveBeenCalled()
    await expect(response.json()).resolves.toMatchObject({
      objects: [
        { id: 'object-a', entityId: 'customer-id', snapshot: { name: 'Customer snapshot' }, preview: { title: 'Customer preview' } },
        { id: 'object-b', entityId: 'staff-id', snapshot: null, preview: null },
      ],
    })
  })

  it('returns a stored snapshot only when the record-aware preview authorizes the viewer', async () => {
    const loadAuthorizedPreview = jest.fn()
      .mockResolvedValueOnce({ title: 'My leave request' })
      .mockResolvedValueOnce(null)
    const loadPreview = jest.fn()
    getMessageObjectTypeMock.mockReturnValue({ loadAuthorizedPreview, loadPreview })
    getGrantedFeaturesMock.mockResolvedValueOnce(['staff.my_leave_requests.view'])
    resolveMessageContextMock.mockImplementationOnce(async () => makeCtx([
      { id: 'object-a', entityModule: 'staff', entityType: 'leave_request', entityId: 'own', entitySnapshot: { status: 'pending' } },
      { id: 'object-b', entityModule: 'staff', entityType: 'leave_request', entityId: 'other', entitySnapshot: { status: 'approved' } },
    ]))

    const response = await GET(new Request(`http://localhost/api/messages/${messageId}`), {
      params: { id: messageId },
    })

    expect(loadAuthorizedPreview).toHaveBeenCalledWith('own', {
      tenantId, organizationId, userId, grantedFeatures: ['staff.my_leave_requests.view'],
      container: expect.objectContaining({ resolve: expect.any(Function) }),
    })
    expect(loadPreview).not.toHaveBeenCalled()
    await expect(response.json()).resolves.toMatchObject({
      objects: [
        { entityId: 'own', preview: { title: 'My leave request' }, snapshot: { status: 'pending' } },
        { entityId: 'other', preview: null, snapshot: null },
      ],
    })
  })

  it('withholds protected previews when it cannot resolve the viewer’s grants', async () => {
    const loadPreview = jest.fn()
    getMessageObjectTypeMock.mockReturnValue({ previewRequiredFeatures: ['sales.orders.view'], loadPreview })
    getGrantedFeaturesMock.mockRejectedValueOnce(new Error('rbac down'))
    resolveMessageContextMock.mockImplementationOnce(async () => makeCtx([
      { id: 'object-a', entityModule: 'sales', entityType: 'order', entityId: 'order-id', entitySnapshot: { name: 'Sales snapshot' } },
    ]))

    const response = await GET(new Request(`http://localhost/api/messages/${messageId}`), {
      params: { id: messageId },
    })

    expect(response.status).toBe(200)
    expect(loadPreview).not.toHaveBeenCalled()
    await expect(response.json()).resolves.toMatchObject({
      objects: [{ id: 'object-a', entityId: 'order-id', snapshot: null, preview: null }],
    })
  })

  it.each([undefined, {}])('withholds object data without an explicit view policy (%p)', async (definition) => {
    const loadPreview = jest.fn()
    getMessageObjectTypeMock.mockReturnValue(definition && { ...definition, loadPreview })
    resolveMessageContextMock.mockImplementationOnce(async () => makeCtx([
      { id: 'object-a', entityModule: 'custom', entityType: 'record', entityId: 'record-id', entitySnapshot: { name: 'Stored snapshot' } },
    ]))

    const response = await GET(new Request(`http://localhost/api/messages/${messageId}`), {
      params: { id: messageId },
    })

    expect(response.status).toBe(200)
    expect(loadPreview).not.toHaveBeenCalled()
    await expect(response.json()).resolves.toMatchObject({
      objects: [{ id: 'object-a', snapshot: null, preview: null }],
    })
  })

  it('propagates a critical enricher failure instead of degrading silently', async () => {
    // `critical: true` is specified as "enricher errors propagate as HTTP errors"
    // (`response-enricher.ts`), and it is the only error the runner re-throws.
    // Catching it here would turn a declared hard failure into a well-formed
    // response that is quietly missing data.
    applyResponseEnricherToRecordMock.mockRejectedValueOnce(new Error('critical enricher blew up'))

    await expect(
      GET(new Request(`http://localhost/api/messages/${messageId}`), { params: { id: messageId } }),
    ).rejects.toThrow('critical enricher blew up')
  })
})

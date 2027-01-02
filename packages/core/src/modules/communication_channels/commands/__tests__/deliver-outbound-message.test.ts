import { LockMode } from '@mikro-orm/core'

jest.mock('../../lib/outbound-routing', () => ({
  resolveOutboundRouting: jest.fn(async (em, input) => {
    const { findOneWithDecryption } = jest.requireMock('@open-mercato/shared/lib/encryption/find')
    const { ChannelThreadMapping, CommunicationChannel } = jest.requireActual('../../data/entities')
    const mapping = await findOneWithDecryption(em, ChannelThreadMapping, {
      messageThreadId: input.message.threadId, ...input.scope,
    }, undefined, input.scope)
    if (!mapping) return null
    const channel = await findOneWithDecryption(em, CommunicationChannel, {
      id: mapping.channelId, deletedAt: null, ...input.scope,
    }, undefined, input.scope)
    return channel ? { mapping, channel } : null
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('../../events', () => ({
  emitCommunicationChannelsEvent: jest.fn(async () => undefined),
}))

jest.mock('../../lib/credential-refresh', () => ({
  refreshCredentialsIfNeeded: jest.fn(async (input: { credentials: Record<string, unknown> }) => ({
    refreshed: false,
    credentials: input.credentials,
  })),
}))

jest.mock('../../lib/thread-token', () => ({
  getOrCreateThreadToken: jest.fn(async () => ({ token: 'tok-1' })),
  buildBodyFooter: jest.fn(() => ({ html: '', plain: '' })),
  buildReferencesId: jest.fn((token: string) => `<om-${token}>`),
}))

import deliverOutboundMessageCommand, {
  COMMUNICATION_CHANNELS_DELIVER_OUTBOUND_COMMAND_ID,
} from '../deliver-outbound-message'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { emitCommunicationChannelsEvent } from '../../events'
import { ExternalMessage } from '../../data/entities'
import { AcceptedOutboundPersistenceError } from '../../lib/accepted-outbound-delivery'
import { buildBodyFooter } from '../../lib/thread-token'
import { refreshCredentialsIfNeeded } from '../../lib/credential-refresh'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryRuntime,
} from '@open-mercato/shared/lib/telemetry/runtime'

const mockFindOne = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
const mockFind = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>
const mockEmit = emitCommunicationChannelsEvent as jest.MockedFunction<typeof emitCommunicationChannelsEvent>
const mockBuildBodyFooter = buildBodyFooter as jest.MockedFunction<typeof buildBodyFooter>

describe('deliverOutboundMessageCommand metadata', () => {
  it('exports the canonical command id', () => {
    expect(COMMUNICATION_CHANNELS_DELIVER_OUTBOUND_COMMAND_ID).toBe(
      'communication_channels.message.deliver_outbound',
    )
    expect(deliverOutboundMessageCommand.id).toBe(COMMUNICATION_CHANNELS_DELIVER_OUTBOUND_COMMAND_ID)
  })

  it('exports an `execute` function on the command handler', () => {
    expect(typeof deliverOutboundMessageCommand.execute).toBe('function')
  })
})

describe('deliverOutboundMessageCommand input schema', () => {
  function emptyCtx() {
    return {
      container: { resolve: () => null } as any,
      auth: null,
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }
  }

  it('rejects malformed messageId', async () => {
    await expect(
      deliverOutboundMessageCommand.execute(
        { messageId: 'not-a-uuid', scope: { tenantId: '11111111-1111-1111-1111-111111111111', organizationId: null } } as never,
        emptyCtx(),
      ),
    ).rejects.toThrow()
  })

  it('rejects missing scope.tenantId', async () => {
    await expect(
      deliverOutboundMessageCommand.execute(
        { messageId: '11111111-1111-1111-1111-111111111111', scope: { organizationId: null } } as never,
        emptyCtx(),
      ),
    ).rejects.toThrow()
  })

  it('accepts a valid input shape (then fails later because DI is empty — that is fine)', async () => {
    // We expect execute() to fail past schema validation. The point of this test
    // is that Zod accepts the shape; richer behaviour is covered by integration tests.
    await expect(
      deliverOutboundMessageCommand.execute(
        {
          messageId: '11111111-1111-1111-1111-111111111111',
          scope: {
            tenantId: '22222222-2222-2222-2222-222222222222',
            organizationId: '33333333-3333-3333-3333-333333333333',
          },
        } as never,
        emptyCtx(),
      ),
    ).rejects.toThrow() // throws due to missing `em` in container — not a schema error
  })
})

// ── Idempotency: outbound double-send guard (Spec 045d §7.3) ────────
describe('deliverOutboundMessageCommand — idempotency (no double-send)', () => {
  const VALID_MSG = '550e8400-e29b-41d4-a716-446655440010'
  const VALID_TENANT = '550e8400-e29b-41d4-a716-446655440020'
  const VALID_ORG = '550e8400-e29b-41d4-a716-446655440030'

  function makeCtx(adapter: Record<string, unknown>) {
    const em: any = {
      create: jest.fn(),
      persist: jest.fn(),
      flush: jest.fn(),
      begin: jest.fn(async () => undefined),
      commit: jest.fn(async () => undefined),
      rollback: jest.fn(async () => undefined),
      getConnection: () => ({
        execute: jest.fn(async (sql: string) =>
          sql.includes('SELECT delivery_status') ? [{ delivery_status: 'pending' }] : [{ id: 'link-1' }],
        ),
      }),
      execute: jest.fn(async (sql: string) =>
        sql.includes('SELECT delivery_status') ? [{ delivery_status: 'pending' }] : [{ id: 'link-1' }],
      ),
      nativeUpdate: jest.fn(async () => 0),
      count: jest.fn(async () => 0),
    }
    em.fork = () => em
    return {
      container: {
        resolve: (name: string) => {
          if (name === 'em') return em
          if (name === 'channelAdapterRegistry') return { get: () => adapter }
          throw new Error(`unexpected resolve: ${name}`)
        },
      },
    } as any
  }

  it('short-circuits an already-sent link without invoking the adapter', async () => {
    mockFindOne.mockReset()
    mockFindOne
      .mockResolvedValueOnce({ id: 'msg-1', threadId: 'thread-1', body: 'hi', bodyFormat: 'text' } as never) // message
      .mockResolvedValueOnce({ id: 'link-1', deliveryStatus: 'sent', externalConversationId: 'conv-1' } as never) // existing already-sent link
      .mockResolvedValueOnce({ messageThreadId: 'thread-1', channelId: 'ch-1', externalConversationId: 'conv-1', externalThreadRef: 'ext-1' } as never) // thread mapping
      .mockResolvedValueOnce({ id: 'ch-1', isActive: true, providerKey: 'gmail', channelType: 'email', userId: 'u-1', credentialsRef: null } as never) // channel

    const sendMessage = jest.fn()
    const result = await deliverOutboundMessageCommand.execute(
      { messageId: VALID_MSG, scope: { tenantId: VALID_TENANT, organizationId: VALID_ORG } } as never,
      makeCtx({ providerKey: 'gmail', sendMessage }),
    )

    expect(result).toEqual({ status: 'already_delivered', messageId: 'msg-1', channelLinkId: 'link-1' })
    expect(sendMessage).not.toHaveBeenCalled()
  })
})

// ── Review fixes: outbound link FK integrity (H1) + reauth signalling (H2) ──
describe('deliverOutboundMessageCommand — link integrity + reauth', () => {
  const MSG = '550e8400-e29b-41d4-a716-446655440010'
  const TENANT = '550e8400-e29b-41d4-a716-446655440020'
  const ORG = '550e8400-e29b-41d4-a716-446655440030'

  type Created = { entity: unknown; data: Record<string, any> }

  function makeCtx(opts: {
    sendResult?: { status: string; externalMessageId?: string; error?: string; metadata?: Record<string, unknown> }
    channelStatus?: string
  }) {
    const created: Created[] = []
    const em: any = {
      create: jest.fn((entity: unknown, data: Record<string, any>) => {
        const obj = { ...data }
        created.push({ entity, data: obj })
        return obj
      }),
      persist: jest.fn(),
      flush: jest.fn(async () => undefined),
      begin: jest.fn(async () => undefined),
      commit: jest.fn(async () => undefined),
      rollback: jest.fn(async () => undefined),
      getConnection: () => ({
        execute: jest.fn(async (sql: string) =>
          sql.includes('SELECT delivery_status') ? [{ delivery_status: 'pending' }] : [{ id: 'link-1' }],
        ),
      }),
      execute: jest.fn(async (sql: string) =>
        sql.includes('SELECT delivery_status') ? [{ delivery_status: 'pending' }] : [{ id: 'link-1' }],
      ),
      nativeUpdate: jest.fn(async () => 0),
      count: jest.fn(async () => 0),
    }
    em.fork = () => em
    em.transactional = jest.fn((callback: (tx: unknown) => Promise<unknown>) => callback(em))
    const channel = {
      id: 'ch-1',
      isActive: true,
      providerKey: 'gmail',
      channelType: 'email',
      userId: 'u-1',
      credentialsRef: null,
      status: opts.channelStatus ?? 'connected',
    }
    const adapter = {
      providerKey: 'gmail',
      capabilities: {},
      convertOutbound: jest.fn(async () => ({ content: { raw: 'x' }, metadata: {} })),
      sendMessage: jest.fn(async () => opts.sendResult ?? { status: 'sent', externalMessageId: 'ext-1' }),
    }
    const ctx = {
      container: {
        resolve: (name: string) => {
          if (name === 'em') return em
          if (name === 'channelAdapterRegistry') return { get: () => adapter }
          if (name === 'integrationCredentialsService') return { resolve: async () => ({}) }
          if (name === 'integrationLogService') return { error: jest.fn() }
          throw new Error(`unexpected resolve: ${name}`)
        },
      },
    } as any
    return { ctx, em, channel, adapter, created }
  }

  function primeFinds(channel: Record<string, any>, link: Record<string, any> | null) {
    mockFindOne.mockReset()
    mockFindOne
      .mockResolvedValueOnce({ id: 'msg-1', threadId: 'thread-1', body: 'hello', bodyFormat: 'text' } as never)
      .mockResolvedValueOnce(link as never)
      .mockResolvedValueOnce({
        messageThreadId: 'thread-1',
        channelId: 'ch-1',
        externalConversationId: 'conv-1',
        externalThreadRef: 'ext-ref-1',
      } as never)
      .mockResolvedValueOnce(channel as never)
  }

  beforeEach(() => {
    mockEmit.mockClear()
  })

  it('records a permanent failure before adapter work when email delivery is disabled', async () => {
    const originalEnv = jest.replaceProperty(process, 'env', {
      ...process.env,
      OM_DISABLE_EMAIL_DELIVERY: 'yes',
    })
    try {
      const { ctx, em, channel, adapter } = makeCtx({})
      const link = { id: 'link-1', deliveryStatus: 'pending', channelMetadata: { to: ['qa@example.test'] } }
      primeFinds(channel, link)
      jest.mocked(refreshCredentialsIfNeeded).mockClear()

      const result = await deliverOutboundMessageCommand.execute(
        { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG }, forceCredentialRefresh: true },
        ctx,
      )

      expect(result).toMatchObject({
        status: 'failed',
        channelLinkId: 'link-1',
        error: 'email_delivery_disabled',
        transient: false,
        requiresReauth: false,
      })
      expect(link).toMatchObject({
        deliveryStatus: 'failed',
        channelMetadata: { to: ['qa@example.test'], lastError: 'email_delivery_disabled', transient: false },
      })
      expect(em.execute).toHaveBeenCalledWith(expect.stringContaining('delivery_outcome_unknown'), expect.any(Array))
      expect(em.flush).not.toHaveBeenCalled()
      expect(mockEmit).toHaveBeenCalledTimes(1)
      expect(mockEmit).toHaveBeenCalledWith(
        'communication_channels.message.delivery_failed',
        expect.objectContaining({ error: 'email_delivery_disabled', transient: false, tenantId: TENANT, organizationId: ORG }),
        { persistent: true, tenantId: TENANT, organizationId: ORG },
      )
      expect(refreshCredentialsIfNeeded).not.toHaveBeenCalled()
      expect(adapter.convertOutbound).not.toHaveBeenCalled()
      expect(adapter.sendMessage).not.toHaveBeenCalled()
    } finally {
      originalEnv.restore()
    }
  })

  it('records a permanent provider_is_tenant_scoped failure for a legacy personal channel on a tenant-scoped adapter', async () => {
    const { ctx, em, channel, adapter } = makeCtx({})
    channel.providerKey = 'ses'
    channel.userId = 'u-1'
    ;(adapter as Record<string, unknown>).channelScope = 'tenant'
    const link = { id: 'link-1', deliveryStatus: 'pending', channelMetadata: { to: ['qa@example.test'] } }
    primeFinds(channel, link)
    jest.mocked(refreshCredentialsIfNeeded).mockClear()

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } },
      ctx,
    )

    expect(result).toMatchObject({
      status: 'failed',
      channelLinkId: 'link-1',
      error: 'provider_is_tenant_scoped',
      transient: false,
      requiresReauth: false,
    })
    expect(link).toMatchObject({
      deliveryStatus: 'failed',
      channelMetadata: { to: ['qa@example.test'], lastError: 'provider_is_tenant_scoped', transient: false },
    })
    expect(em.execute).toHaveBeenCalledWith(expect.stringContaining('delivery_outcome_unknown'), expect.any(Array))
    expect(em.flush).not.toHaveBeenCalled()
    expect(mockEmit).toHaveBeenCalledTimes(1)
    expect(mockEmit).toHaveBeenCalledWith(
      'communication_channels.message.delivery_failed',
      expect.objectContaining({ error: 'provider_is_tenant_scoped', transient: false, tenantId: TENANT, organizationId: ORG }),
      { persistent: true, tenantId: TENANT, organizationId: ORG },
    )
    expect(refreshCredentialsIfNeeded).not.toHaveBeenCalled()
    expect(adapter.convertOutbound).not.toHaveBeenCalled()
    expect(adapter.sendMessage).not.toHaveBeenCalled()
  })

  it('persists a non-null external_message_id on the outbound link (H1)', async () => {
    const link: Record<string, any> = { id: 'link-1', deliveryStatus: 'pending', channelPayload: null, channelMetadata: null }
    const { ctx, channel, created } = makeCtx({ sendResult: { status: 'sent', externalMessageId: 'ext-1' } })
    primeFinds(channel, link)

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    expect((result as any).status).toBe('delivered')
    const extMsg = created.find((c) => c.entity === ExternalMessage)
    expect(extMsg).toBeDefined()
    expect(typeof extMsg!.data.id).toBe('string')
    expect((extMsg!.data.id as string).length).toBeGreaterThan(0)
    expect(typeof link.externalMessageId).toBe('string')
    expect(link.externalMessageId).toBe(extMsg!.data.id)
    // The adapter's convertOutbound returns empty metadata (the IMAP/SMTP case,
    // where the transport mints the Message-ID). The hub MUST still persist a
    // `messageId` on the link — falling back to the RFC2822 id the recipient
    // replies to — so inbound JWZ thread-matching + sent-folder dedup can resolve
    // this outbound message.
    expect((link.channelMetadata as Record<string, unknown>).messageId).toBe('ext-1')
  })

  it('does not persist the adapter rawMessage buffer on the link channel metadata (#7099)', async () => {
    const link: Record<string, unknown> = { id: 'link-1', deliveryStatus: 'pending', channelPayload: null, channelMetadata: null }
    const { ctx, channel, adapter } = makeCtx({ sendResult: { status: 'sent', externalMessageId: 'ext-1' } })
    adapter.convertOutbound.mockResolvedValueOnce({
      content: { raw: 'x' },
      metadata: { rawMessage: Buffer.from('MIME-Version: 1.0'), messageId: '<rfc-1@example.com>', to: ['a@example.com'] },
    } as never)
    primeFinds(channel, link)

    await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    const sendArgs = adapter.sendMessage.mock.calls[0] as unknown as [{ metadata: Record<string, unknown> }]
    expect(sendArgs[0].metadata.rawMessage).toBeInstanceOf(Buffer)
    expect(link.channelMetadata).not.toHaveProperty('rawMessage')
    expect(link.channelMetadata).toMatchObject({ messageId: 'rfc-1@example.com', to: ['a@example.com'] })
  })

  it('carries the provider timestamp on the emitted message.sent payload (#6095)', async () => {
    // Same contract as the inbound path: the consuming customers subscriber
    // dates its interaction from the event, never from the ExternalMessage row.
    const link: Record<string, any> = { id: 'link-1', deliveryStatus: 'pending', channelPayload: null, channelMetadata: null }
    const { ctx, channel, created } = makeCtx({ sendResult: { status: 'sent', externalMessageId: 'ext-1' } })
    primeFinds(channel, link)

    await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    const extMsg = created.find((c) => c.entity === ExternalMessage)
    expect(extMsg!.data.providerTimestamp).toBeInstanceOf(Date)
    const sentCall = mockEmit.mock.calls.find(
      (call: unknown[]) => call[0] === 'communication_channels.message.sent',
    )
    expect(sentCall).toBeDefined()
    expect((sentCall as any[])[1]).toMatchObject({
      providerTimestamp: (extMsg!.data.providerTimestamp as Date).toISOString(),
    })
  })

  it('stores the RFC2822 Message-ID bracket-stripped so inbound dedup/JWZ matching resolves it (regression)', async () => {
    const link: Record<string, any> = { id: 'link-1', deliveryStatus: 'pending', channelPayload: null, channelMetadata: null }
    const { ctx, channel } = makeCtx({ sendResult: { status: 'sent', externalMessageId: '<rfc-abc@example.com>' } })
    primeFinds(channel, link)

    await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    // `normalizeMimeInbound` stores inbound message ids bracket-stripped, and both the
    // sent-folder dedup and the JWZ thread matcher compare against that stripped form.
    // The outbound link MUST persist the same convention, otherwise '<id>' vs 'id'
    // silently mismatches and every outbound message is re-ingested / fails to thread.
    expect((link.channelMetadata as Record<string, unknown>).messageId).toBe('rfc-abc@example.com')
  })

  it('preserves partial SMTP delivery details and a reply-matchable message ID on the failed link', async () => {
    const error = 'SMTP_SEND_PARTIALLY_REJECTED: relay rejected 1 of 2 recipients'
    const providerMetadata = {
      accepted: ['accepted@example.com'],
      rejected: ['rejected@example.com'],
    }
    const link = {
      id: 'link-1',
      deliveryStatus: 'pending',
      channelPayload: null,
      channelMetadata: { subject: 'Hello' },
    }
    const { ctx, channel, created } = makeCtx({
      sendResult: {
        status: 'failed',
        error,
        externalMessageId: '<smtp-1@example.com>',
        metadata: { ...providerMetadata, rawMessage: Buffer.from('MIME-Version: 1.0') },
      },
    })
    primeFinds(channel, link)

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } },
      ctx,
    )

    expect(result).toMatchObject({ status: 'failed', error, transient: false, requiresReauth: false })
    expect(link.deliveryStatus).toBe('failed')
    expect(link.channelMetadata).toMatchObject({
      subject: 'Hello',
      externalMessageId: '<smtp-1@example.com>',
      messageId: 'smtp-1@example.com',
      lastError: error,
    })
    expect(link.channelMetadata).toHaveProperty('lastErrorMetadata', providerMetadata)
    expect(created.some(({ entity }) => entity === ExternalMessage)).toBe(false)
    expect(mockEmit).toHaveBeenCalledWith(
      'communication_channels.message.delivery_failed',
      expect.objectContaining({ error, transient: false }),
      expect.anything(),
    )
  })

  it('flips the channel to requires_reauth and emits the event on a 401 (H2)', async () => {
    const lastErrorMetadata = { response: 'Previous failure' }
    const link = { id: 'link-1', deliveryStatus: 'failed', channelPayload: null, channelMetadata: { lastErrorMetadata } }
    const { ctx, channel, adapter } = makeCtx({
      sendResult: { status: 'failed', externalMessageId: '', error: '401 Unauthorized' },
      channelStatus: 'connected',
    })
    primeFinds(channel, link)

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    expect((result as any).status).toBe('failed')
    expect((result as any).requiresReauth).toBe(true)
    expect(channel.status).toBe('requires_reauth')
    expect(adapter.convertOutbound).toHaveBeenCalledWith(expect.objectContaining({
      channelMetadata: expect.not.objectContaining({ lastErrorMetadata }),
    }))
    expect(link.channelMetadata).not.toHaveProperty('lastErrorMetadata')
    expect(link.channelMetadata).not.toHaveProperty('externalMessageId')
    expect(link.channelMetadata).not.toHaveProperty('messageId')
    expect(mockEmit).toHaveBeenCalledWith(
      'communication_channels.channel.requires_reauth',
      expect.objectContaining({ channelId: 'ch-1' }),
      expect.anything(),
    )
  })

  it('resets a requires_reauth channel back to connected after a successful send (H2 self-heal)', async () => {
    const link: Record<string, any> = { id: 'link-1', deliveryStatus: 'pending', channelPayload: null, channelMetadata: null }
    const { ctx, channel } = makeCtx({ sendResult: { status: 'sent', externalMessageId: 'ext-1' }, channelStatus: 'requires_reauth' })
    primeFinds(channel, link)

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    expect((result as any).status).toBe('delivered')
    expect(channel.status).toBe('connected')
  })

  it('defers to the race winner on a pending-link unique violation instead of double-sending', async () => {
    const { ctx, em, channel, adapter } = makeCtx({ sendResult: { status: 'sent', externalMessageId: 'ext-1' } })
    // No existing link → the command creates the 'pending' link; a concurrent
    // delivery already inserted it, so the flush hits message_channel_links_message_uq.
    primeFinds(channel, null)
    mockFindOne.mockResolvedValueOnce({ id: 'winner-link', deliveryStatus: 'pending' } as never) // re-fetch after 23505
    em.flush = jest.fn(async () => {
      throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' })
    })

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    expect(result).toEqual({ status: 'already_delivered', messageId: 'msg-1', channelLinkId: 'winner-link' })
    expect(adapter.sendMessage).not.toHaveBeenCalled()
  })

  describe('success flush loses to the stored provider copy', () => {
    const uniqueViolation = () =>
      Object.assign(new Error('duplicate key value violates unique constraint "external_messages_channel_external_uq"'), {
        code: '23505',
        constraint: 'external_messages_channel_external_uq',
      })
    const reportError = jest.fn()
    const rowLock = { lockMode: LockMode.PESSIMISTIC_WRITE }

    beforeEach(() => {
      reportError.mockReset()
      registerTelemetryRuntime({ reportError } as unknown as TelemetryRuntime)
    })

    afterEach(() => {
      resetTelemetryRuntime()
    })

    function storedCopyLookups() {
      return mockFindOne.mock.calls.filter((call) => call[1] === ExternalMessage)
    }

    async function runDelivery(ctx: unknown) {
      return deliverOutboundMessageCommand.execute(
        { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
        ctx as never,
      )
    }

    function expectReported(violation: unknown, reason: string) {
      expect(reportError).toHaveBeenCalledWith(violation, {
        module: 'communication_channels',
        code: 'communication_channels.outbound_success_persist_conflict',
        attributes: { reason, messageId: 'msg-1', channelId: 'ch-1', channelLinkId: 'link-1' },
      })
    }

    async function expectPersistenceError(run: Promise<unknown>, transient: boolean) {
      const error = await run.then(() => null, (thrown: unknown) => thrown)
      expect(error).toBeInstanceOf(AcceptedOutboundPersistenceError)
      expect((error as AcceptedOutboundPersistenceError).transient).toBe(transient)
    }

    it('records the delivery on the stored copy under row locks instead of leaving the link pending', async () => {
      const link = { id: 'link-1', deliveryStatus: 'pending', channelPayload: null, channelMetadata: null }
      const { ctx, em, channel, adapter } = makeCtx({
        sendResult: { status: 'sent', externalMessageId: 'ext-1' },
        channelStatus: 'requires_reauth',
      })
      primeFinds(channel, link)
      const freshLink = { id: 'link-1', deliveryStatus: 'pending', channelMetadata: { attempt: 1 } }
      const freshChannel = { id: 'ch-1', status: 'requires_reauth' }
      mockFindOne
        .mockResolvedValueOnce({ id: 'stored-ext', direction: 'inbound' } as never)
        .mockResolvedValueOnce(freshLink as never)
        .mockResolvedValueOnce(freshChannel as never)
        .mockResolvedValueOnce(null as never)
      em.flush = jest.fn().mockRejectedValueOnce(uniqueViolation()).mockResolvedValue(undefined)

      const result = await runDelivery(ctx)

      expect(result).toEqual({
        status: 'delivered',
        messageId: 'msg-1',
        channelLinkId: 'link-1',
        externalMessageId: 'stored-ext',
        providerKey: 'gmail',
      })
      expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
      expect(em.transactional).toHaveBeenCalledTimes(1)
      expect(storedCopyLookups()).toHaveLength(1)
      expect(storedCopyLookups()[0][2]).toEqual({ channelId: 'ch-1', externalMessageId: 'ext-1', tenantId: TENANT })
      expect(storedCopyLookups()[0][3]).toEqual(rowLock)
      const linkLookup = mockFindOne.mock.calls.find((call) => call[2] && (call[2] as Record<string, unknown>).id === 'link-1')
      expect(linkLookup?.[3]).toEqual(rowLock)
      expect(freshLink).toMatchObject({
        deliveryStatus: 'sent',
        externalMessageId: 'stored-ext',
        channelMetadata: { attempt: 1, externalMessageId: 'ext-1', messageId: 'ext-1' },
      })
      expect(freshChannel.status).toBe('connected')
      expect(freshChannel).toMatchObject({ lifecycleGeneration: { sql: 'lifecycle_generation + 1' } })
      expect(em.flush).toHaveBeenCalledTimes(2)
      expect(mockEmit).toHaveBeenCalledWith(
        'communication_channels.message.sent',
        expect.objectContaining({ externalMessageId: 'stored-ext', channelLinkId: 'link-1' }),
        expect.anything(),
      )
      expect(mockEmit).not.toHaveBeenCalledWith('communication_channels.message.delivery_failed', expect.anything(), expect.anything())
      expect(reportError).not.toHaveBeenCalled()
    })

    it('records the delivery on the stored copy when a receipt retry hits it', async () => {
      const link = { id: 'link-1', deliveryStatus: 'pending', channelPayload: null, channelMetadata: null }
      const { ctx, em, channel, adapter } = makeCtx({})
      const channelLinkId = '22222222-2222-4222-8222-222222222222'
      const channelId = '33333333-3333-4333-8333-333333333333'
      link.id = channelLinkId
      channel.id = channelId
      primeFinds(channel, link)
      const freshLink = { id: channelLinkId, deliveryStatus: 'pending', channelMetadata: null }
      mockFindOne.mockReset()
      mockFindOne
        .mockResolvedValueOnce({ id: MSG, threadId: 'thread-1', body: 'hello', bodyFormat: 'text' } as never)
        .mockResolvedValueOnce(link as never)
        .mockResolvedValueOnce({
          messageThreadId: 'thread-1',
          channelId,
          externalConversationId: 'conv-1',
          externalThreadRef: 'ext-ref-1',
        } as never)
        .mockResolvedValueOnce(channel as never)
        .mockResolvedValueOnce({ id: 'stored-ext', direction: 'inbound' } as never)
        .mockResolvedValueOnce(freshLink as never)
        .mockResolvedValueOnce({ id: 'ch-1', status: 'connected' } as never)
        .mockResolvedValueOnce(null as never)
      em.flush = jest.fn().mockRejectedValueOnce(uniqueViolation()).mockResolvedValue(undefined)

      const result = await deliverOutboundMessageCommand.execute(
        {
          messageId: MSG,
          scope: { tenantId: TENANT, organizationId: ORG },
          acceptedDelivery: {
            messageId: MSG,
            channelLinkId,
            channelId,
            status: 'sent',
            externalMessageId: 'ext-1',
            messageIdHeader: 'ext-1',
            providerTimestamp: '2026-12-01T10:00:00.000Z',
          },
        } as never,
        { ...ctx, auth: null, systemActor: true } as never,
      )

      expect(result).toMatchObject({ status: 'delivered', externalMessageId: 'stored-ext' })
      expect(adapter.sendMessage).not.toHaveBeenCalled()
      expect(freshLink).toMatchObject({ deliveryStatus: 'sent', externalMessageId: 'stored-ext' })
      expect(mockEmit).toHaveBeenCalledWith(
        'communication_channels.message.sent',
        expect.objectContaining({ externalMessageId: 'stored-ext', providerTimestamp: '2026-12-01T10:00:00.000Z' }),
        expect.anything(),
      )
    })

    it('defers to an overlapping delivery of the same message that committed first', async () => {
      const link = { id: 'link-1', deliveryStatus: 'pending', channelPayload: null, channelMetadata: null }
      const { ctx, em, channel, adapter } = makeCtx({ sendResult: { status: 'sent', externalMessageId: 'ext-1' } })
      primeFinds(channel, link)
      const freshLink = {
        id: 'link-1',
        deliveryStatus: 'sent',
        externalMessageId: 'overlap-ext',
        channelMetadata: { messageId: 'winner' },
      }
      mockFindOne
        .mockResolvedValueOnce({ id: 'overlap-ext', direction: 'outbound' } as never)
        .mockResolvedValueOnce(freshLink as never)
        .mockResolvedValueOnce({ id: 'ch-1', status: 'connected' } as never)
      em.flush = jest.fn().mockRejectedValueOnce(uniqueViolation()).mockResolvedValue(undefined)

      const result = await runDelivery(ctx)

      expect(result).toEqual({ status: 'already_delivered', messageId: 'msg-1', channelLinkId: 'link-1' })
      expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
      expect(em.flush).toHaveBeenCalledTimes(1)
      expect(freshLink).toEqual({
        id: 'link-1',
        deliveryStatus: 'sent',
        externalMessageId: 'overlap-ext',
        channelMetadata: { messageId: 'winner' },
      })
      expect(mockEmit).not.toHaveBeenCalledWith('communication_channels.message.sent', expect.anything(), expect.anything())
      expect(reportError).not.toHaveBeenCalled()
    })

    it('defers when an overlapping delivery already recorded itself on the inbound copy', async () => {
      const link = { id: 'link-1', deliveryStatus: 'pending', channelPayload: null, channelMetadata: null }
      const { ctx, em, channel } = makeCtx({ sendResult: { status: 'sent', externalMessageId: 'ext-1' } })
      primeFinds(channel, link)
      mockFindOne
        .mockResolvedValueOnce({ id: 'stored-ext', direction: 'inbound' } as never)
        .mockResolvedValueOnce({ id: 'link-1', deliveryStatus: 'sent', externalMessageId: 'stored-ext', channelMetadata: {} } as never)
        .mockResolvedValueOnce({ id: 'ch-1', status: 'connected' } as never)
      em.flush = jest.fn().mockRejectedValueOnce(uniqueViolation()).mockResolvedValue(undefined)

      const result = await runDelivery(ctx)

      expect(result).toEqual({ status: 'already_delivered', messageId: 'msg-1', channelLinkId: 'link-1' })
      expect(em.flush).toHaveBeenCalledTimes(1)
      expect(mockEmit).not.toHaveBeenCalledWith('communication_channels.message.sent', expect.anything(), expect.anything())
    })

    it('completes a failed link whose own outbound row was stored by an earlier attempt', async () => {
      const link = { id: 'link-1', deliveryStatus: 'failed', channelPayload: null, channelMetadata: null }
      const { ctx, em, channel } = makeCtx({ sendResult: { status: 'sent', externalMessageId: 'ext-1' } })
      primeFinds(channel, link)
      const freshLink = {
        id: 'link-1',
        deliveryStatus: 'pending',
        externalMessageId: 'earlier-ext',
        channelMetadata: { lastError: 'connection reset' },
      }
      mockFindOne
        .mockResolvedValueOnce({ id: 'earlier-ext', direction: 'outbound' } as never)
        .mockResolvedValueOnce(freshLink as never)
        .mockResolvedValueOnce({ id: 'ch-1', status: 'connected' } as never)
      em.flush = jest.fn()
        .mockRejectedValueOnce(uniqueViolation())
        .mockResolvedValue(undefined)

      const result = await runDelivery(ctx)

      expect(result).toMatchObject({ status: 'delivered', externalMessageId: 'earlier-ext' })
      expect(freshLink).toMatchObject({ deliveryStatus: 'sent', externalMessageId: 'earlier-ext' })
      expect(mockEmit).toHaveBeenCalledWith(
        'communication_channels.message.sent',
        expect.objectContaining({ externalMessageId: 'earlier-ext' }),
        expect.anything(),
      )
      expect(reportError).not.toHaveBeenCalled()
    })

    it('defers when the link is already delivered on another row', async () => {
      const link = { id: 'link-1', deliveryStatus: 'pending', channelPayload: null, channelMetadata: null }
      const { ctx, em, channel } = makeCtx({ sendResult: { status: 'sent', externalMessageId: 'ext-2' } })
      primeFinds(channel, link)
      const freshLink = { id: 'link-1', deliveryStatus: 'sent', externalMessageId: 'winner-ext', channelMetadata: {} }
      mockFindOne
        .mockResolvedValueOnce({ id: 'own-copy-ext', direction: 'inbound' } as never)
        .mockResolvedValueOnce(freshLink as never)
        .mockResolvedValueOnce({ id: 'ch-1', status: 'connected' } as never)
      em.flush = jest.fn().mockRejectedValueOnce(uniqueViolation()).mockResolvedValue(undefined)

      const result = await runDelivery(ctx)

      expect(result).toEqual({ status: 'already_delivered', messageId: 'msg-1', channelLinkId: 'link-1' })
      expect(freshLink.externalMessageId).toBe('winner-ext')
      expect(em.flush).toHaveBeenCalledTimes(1)
    })

    it('refuses an inbound copy another delivery already claimed', async () => {
      const link = { id: 'link-1', deliveryStatus: 'pending', channelPayload: null, channelMetadata: null }
      const { ctx, em, channel } = makeCtx({ sendResult: { status: 'sent', externalMessageId: 'ext-1' } })
      primeFinds(channel, link)
      const freshLink = { id: 'link-1', deliveryStatus: 'pending', externalMessageId: null, channelMetadata: null }
      mockFindOne
        .mockResolvedValueOnce({ id: 'stored-ext', direction: 'inbound' } as never)
        .mockResolvedValueOnce(freshLink as never)
        .mockResolvedValueOnce({ id: 'ch-1', status: 'connected' } as never)
        .mockResolvedValueOnce({ id: 'link-other', direction: 'outbound', externalMessageId: 'stored-ext' } as never)
      const violation = uniqueViolation()
      em.flush = jest.fn().mockRejectedValueOnce(violation)

      await expectPersistenceError(runDelivery(ctx), false)

      expect(mockFindOne.mock.calls.at(-1)?.[2]).toEqual({
        externalMessageId: 'stored-ext',
        direction: 'outbound',
        id: { $ne: 'link-1' },
        tenantId: TENANT,
      })
      expect(freshLink.deliveryStatus).toBe('pending')
      expect(mockEmit).not.toHaveBeenCalledWith('communication_channels.message.sent', expect.anything(), expect.anything())
      expectReported(violation, 'stored_row_of_other_message')
    })

    it.each([
      { label: 'a deadlock', recoveryErr: Object.assign(new Error('deadlock detected'), { code: '40P01' }), transient: true },
      { label: 'a permanent error', recoveryErr: new Error('value too long for type character varying(255)'), transient: false },
    ])('reports a recovery that fails with $label and keeps its transience for the retry', async ({ recoveryErr, transient }) => {
      const link = { id: 'link-1', deliveryStatus: 'pending', channelPayload: null, channelMetadata: null }
      const { ctx, em, channel } = makeCtx({ sendResult: { status: 'sent', externalMessageId: 'ext-1' } })
      primeFinds(channel, link)
      mockFindOne
        .mockResolvedValueOnce({ id: 'stored-ext', direction: 'inbound' } as never)
        .mockResolvedValueOnce({ id: 'link-1', deliveryStatus: 'pending', channelMetadata: null } as never)
        .mockResolvedValueOnce({ id: 'ch-1', status: 'connected' } as never)
        .mockResolvedValueOnce(null as never)
      const violation = uniqueViolation()
      em.flush = jest.fn().mockRejectedValueOnce(violation).mockRejectedValueOnce(recoveryErr)

      await expectPersistenceError(runDelivery(ctx), transient)

      expect(reportError).toHaveBeenCalledWith(recoveryErr, {
        module: 'communication_channels',
        code: 'communication_channels.outbound_success_persist_conflict',
        attributes: { reason: 'stored_copy_write_failed', messageId: 'msg-1', channelId: 'ch-1', channelLinkId: 'link-1' },
      })
      expect(mockEmit).not.toHaveBeenCalledWith('communication_channels.message.sent', expect.anything(), expect.anything())
    })

    it('refuses an outbound row that belongs to another message', async () => {
      const link = { id: 'link-1', deliveryStatus: 'pending', channelPayload: null, channelMetadata: null }
      const { ctx, em, channel } = makeCtx({ sendResult: { status: 'sent', externalMessageId: 'ext-1' } })
      primeFinds(channel, link)
      const freshLink = { id: 'link-1', deliveryStatus: 'pending', externalMessageId: null, channelMetadata: null }
      mockFindOne
        .mockResolvedValueOnce({ id: 'other-message-ext', direction: 'outbound' } as never)
        .mockResolvedValueOnce(freshLink as never)
        .mockResolvedValueOnce({ id: 'ch-1', status: 'connected' } as never)
      const violation = uniqueViolation()
      em.flush = jest.fn().mockRejectedValueOnce(violation)

      await expectPersistenceError(runDelivery(ctx), false)

      expect(freshLink.deliveryStatus).toBe('pending')
      expect(freshLink.externalMessageId).toBeNull()
      expectReported(violation, 'stored_row_of_other_message')
    })

    it('refuses to look up a stored copy for an empty provider id', async () => {
      const link = { id: 'link-1', deliveryStatus: 'pending', channelPayload: null, channelMetadata: null }
      const { ctx, em, channel } = makeCtx({ sendResult: { status: 'sent', externalMessageId: '' } })
      primeFinds(channel, link)
      const violation = uniqueViolation()
      em.flush = jest.fn().mockRejectedValueOnce(violation)

      await expect(runDelivery(ctx)).rejects.toBeInstanceOf(AcceptedOutboundPersistenceError)

      expect(storedCopyLookups()).toHaveLength(0)
      expectReported(violation, 'empty_provider_message_id')
    })

    it('keeps failing and reports it when no stored copy holds the provider id', async () => {
      const link = { id: 'link-1', deliveryStatus: 'pending', channelPayload: null, channelMetadata: null }
      const { ctx, em, channel } = makeCtx({ sendResult: { status: 'sent', externalMessageId: 'ext-1' } })
      primeFinds(channel, link)
      mockFindOne.mockResolvedValueOnce(null as never)
      const violation = uniqueViolation()
      em.flush = jest.fn().mockRejectedValueOnce(violation)

      await expectPersistenceError(runDelivery(ctx), false)

      expectReported(violation, 'no_stored_copy')
    })

    it('does not look for a stored copy when the success flush violates another unique index', async () => {
      const link = { id: 'link-1', deliveryStatus: 'pending', channelPayload: null, channelMetadata: null }
      const { ctx, em, channel } = makeCtx({ sendResult: { status: 'sent', externalMessageId: 'ext-1' } })
      primeFinds(channel, link)
      const violation = Object.assign(
        new Error('duplicate key value violates unique constraint "channel_thread_tokens_thread_uq"'),
        { code: '23505', constraint: 'channel_thread_tokens_thread_uq' },
      )
      em.flush = jest.fn().mockRejectedValueOnce(violation)

      await expectPersistenceError(runDelivery(ctx), false)

      expect(storedCopyLookups()).toHaveLength(0)
      expect(reportError).toHaveBeenCalledWith(violation, {
        module: 'communication_channels',
        code: 'communication_channels.outbound_success_persist_conflict',
        attributes: {
          reason: 'other_unique_constraint',
          constraint: 'channel_thread_tokens_thread_uq',
          messageId: 'msg-1',
          channelId: 'ch-1',
          channelLinkId: 'link-1',
        },
      })
    })

    it('still looks for a stored copy when the unique violation names no constraint', async () => {
      const link = { id: 'link-1', deliveryStatus: 'pending', channelPayload: null, channelMetadata: null }
      const { ctx, em, channel } = makeCtx({ sendResult: { status: 'sent', externalMessageId: 'ext-1' } })
      primeFinds(channel, link)
      mockFindOne.mockResolvedValueOnce(null as never)
      const violation = Object.assign(new Error('duplicate key'), { code: '23505' })
      em.flush = jest.fn().mockRejectedValueOnce(violation)

      await expectPersistenceError(runDelivery(ctx), false)

      expect(storedCopyLookups()).toHaveLength(1)
      expectReported(violation, 'no_stored_copy')
    })

    it('keeps failing and reports it when the delivery rows vanished', async () => {
      const link = { id: 'link-1', deliveryStatus: 'pending', channelPayload: null, channelMetadata: null }
      const { ctx, em, channel } = makeCtx({ sendResult: { status: 'sent', externalMessageId: 'ext-1' } })
      primeFinds(channel, link)
      mockFindOne
        .mockResolvedValueOnce({ id: 'stored-ext', direction: 'inbound' } as never)
        .mockResolvedValueOnce(null as never)
        .mockResolvedValueOnce({ id: 'ch-1', status: 'connected' } as never)
      const violation = uniqueViolation()
      em.flush = jest.fn().mockRejectedValueOnce(violation)

      await expectPersistenceError(runDelivery(ctx), false)

      expectReported(violation, 'delivery_rows_missing')
      expect(mockFindOne.mock.calls.at(-1)?.[2]).toEqual({ id: 'ch-1', tenantId: TENANT, deletedAt: null })
    })

    it('does not look for a stored copy when the success flush fails for another reason', async () => {
      const link = { id: 'link-1', deliveryStatus: 'pending', channelPayload: null, channelMetadata: null }
      const { ctx, em, channel } = makeCtx({ sendResult: { status: 'sent', externalMessageId: 'ext-1' } })
      primeFinds(channel, link)
      em.flush = jest.fn().mockRejectedValueOnce(new Error('connection reset')).mockResolvedValue(undefined)

      await expect(runDelivery(ctx)).rejects.toBeInstanceOf(AcceptedOutboundPersistenceError)

      expect(storedCopyLookups()).toHaveLength(0)
      expect(em.transactional).not.toHaveBeenCalled()
      expect(reportError).not.toHaveBeenCalled()
    })
  })
})

// ── Chat reply threading: the hub-side producer of `replyToExternalId` (#5541) ──
describe('deliverOutboundMessageCommand — outbound reply threading', () => {
  const MSG = '550e8400-e29b-41d4-a716-446655440010'
  const TENANT = '550e8400-e29b-41d4-a716-446655440020'
  const ORG = '550e8400-e29b-41d4-a716-446655440030'
  const PARENT_MSG = '550e8400-e29b-41d4-a716-446655440040'
  const PARENT_EXTERNAL_ROW = '550e8400-e29b-41d4-a716-446655440050'
  const PARENT_SNOWFLAKE = '1541185400817852538'

  function makeCtx(capabilities: Record<string, unknown> | undefined) {
    const em: any = {
      create: jest.fn((_entity: unknown, data: Record<string, any>) => ({ ...data })),
      persist: jest.fn(),
      flush: jest.fn(async () => undefined),
      begin: jest.fn(async () => undefined),
      commit: jest.fn(async () => undefined),
      rollback: jest.fn(async () => undefined),
      getConnection: () => ({
        execute: jest.fn(async (sql: string) =>
          sql.includes('SELECT delivery_status') ? [{ delivery_status: 'pending' }] : [{ id: 'link-1' }],
        ),
      }),
      execute: jest.fn(async (sql: string) =>
        sql.includes('SELECT delivery_status') ? [{ delivery_status: 'pending' }] : [{ id: 'link-1' }],
      ),
      nativeUpdate: jest.fn(async () => 0),
      count: jest.fn(async () => 0),
    }
    em.fork = () => em
    const adapter = {
      providerKey: 'discord',
      // Real Discord declares `recipientFormat: 'provider-native'` — merge it
      // in so these threading tests stay realistic (and keep exercising the
      // outbound footer gate in `deliver-outbound-message.ts`) even when a
      // test only cares about overriding `threading`.
      capabilities: { recipientFormat: 'provider-native', ...(capabilities ?? {}) },
      convertOutbound: jest.fn(async () => ({ content: { text: 'hi' }, metadata: {} })),
      sendMessage: jest.fn(async () => ({ status: 'sent', externalMessageId: 'discord-new-1' })),
    }
    const ctx = {
      container: {
        resolve: (name: string) => {
          if (name === 'em') return em
          if (name === 'channelAdapterRegistry') return { get: () => adapter }
          if (name === 'integrationCredentialsService') return { resolve: async () => ({}) }
          if (name === 'integrationLogService') return { error: jest.fn() }
          throw new Error(`unexpected resolve: ${name}`)
        },
      },
    } as any
    return { ctx, adapter }
  }

  function primeFinds(
    parentMessageId: string | null,
    linkChannelMetadata: Record<string, unknown> | null = null,
  ) {
    mockFindOne.mockReset()
    mockFindOne
      .mockResolvedValueOnce({
        id: 'msg-1',
        threadId: 'thread-1',
        parentMessageId,
        body: 'hello',
        bodyFormat: 'markdown',
      } as never) // the message being delivered
      .mockResolvedValueOnce({
        id: 'link-1',
        externalConversationId: 'conv-1',
        deliveryStatus: 'pending',
        channelPayload: null,
        channelMetadata: linkChannelMetadata,
      } as never) // this message's own link
      .mockResolvedValueOnce({
        messageThreadId: 'thread-1',
        channelId: 'ch-1',
        externalConversationId: 'conv-1',
        externalThreadRef: 'discord-channel:999',
      } as never) // thread mapping
      .mockResolvedValueOnce({
        id: 'ch-1',
        isActive: true,
        providerKey: 'discord',
        channelType: 'chat',
        userId: 'u-1',
        credentialsRef: null,
        status: 'connected',
      } as never) // channel
  }

  beforeEach(() => {
    mockEmit.mockClear()
  })

  it('hands a threading adapter the parent message external id', async () => {
    primeFinds(PARENT_MSG)
    mockFind
      .mockResolvedValueOnce([] as never) // participants of the delivered message
      .mockResolvedValueOnce([{
        id: 'link-parent',
        externalMessageId: PARENT_EXTERNAL_ROW,
        externalConversationId: 'conv-1',
      }] as never) // parent links
    mockFindOne
      .mockResolvedValueOnce({
        id: PARENT_EXTERNAL_ROW,
        externalMessageId: PARENT_SNOWFLAKE,
        conversationId: 'conv-1',
      } as never) // parent ExternalMessage
    const { ctx, adapter } = makeCtx({ threading: true })

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    expect((result as any).status).toBe('delivered')
    const converted = adapter.convertOutbound.mock.calls[0][0] as { channelMetadata: Record<string, unknown> }
    expect(converted.channelMetadata.replyToExternalId).toBe(PARENT_SNOWFLAKE)
  })

  it('sends unthreaded when the adapter does not declare threading', async () => {
    // The exact state #5541 reported: without a capability check the hub would
    // hand every provider a key most of them silently drop.
    primeFinds(PARENT_MSG)
    const { ctx, adapter } = makeCtx({ threading: false })

    await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    const converted = adapter.convertOutbound.mock.calls[0][0] as { channelMetadata: Record<string, unknown> }
    expect(converted.channelMetadata.replyToExternalId).toBeUndefined()
  })

  it('sends unthreaded when the message is not a reply', async () => {
    primeFinds(null)
    const { ctx, adapter } = makeCtx({ threading: true })

    await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    const converted = adapter.convertOutbound.mock.calls[0][0] as { channelMetadata: Record<string, unknown> }
    expect(converted.channelMetadata.replyToExternalId).toBeUndefined()
  })

  // Security (#9738): the email-threading footer/token is a visible, copyable
  // body marker — a real Discord user could paste it into an unrelated
  // conversation to graft that conversation onto this thread (see the inbound
  // gate in `ingest-inbound-message.test.ts`). A provider-native channel must
  // never have it appended to the outbound body in the first place.
  it('never builds the email thread-token footer for a provider-native (Discord) send', async () => {
    mockBuildBodyFooter.mockClear()
    primeFinds(null)
    const { ctx } = makeCtx({ threading: true })

    await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    expect(mockBuildBodyFooter).not.toHaveBeenCalled()
  })

  it('still builds the footer for an email-shaped adapter (control)', async () => {
    mockBuildBodyFooter.mockClear()
    primeFinds(null)
    const { ctx } = makeCtx({ threading: true, recipientFormat: 'email' })

    await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    expect(mockBuildBodyFooter).toHaveBeenCalledWith('tok-1')
  })

  it('delivers unthreaded rather than failing when the parent lookup throws', async () => {
    primeFinds(PARENT_MSG)
    mockFindOne.mockRejectedValueOnce(new Error('connection reset') as never)
    const { ctx, adapter } = makeCtx({ threading: true })

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    expect((result as any).status).toBe('delivered')
    const converted = adapter.convertOutbound.mock.calls[0][0] as { channelMetadata: Record<string, unknown> }
    expect(converted.channelMetadata.replyToExternalId).toBeUndefined()
  })

  it('does not let caller-supplied link metadata override the hub-resolved parent', async () => {
    mockFindOne.mockReset()
    mockFind
      .mockResolvedValueOnce([] as never) // participants of the delivered message
      .mockResolvedValueOnce([{
        id: 'link-parent',
        externalMessageId: PARENT_EXTERNAL_ROW,
        externalConversationId: 'conv-1',
      }] as never) // parent links
    mockFindOne
      .mockResolvedValueOnce({
        id: 'msg-1',
        threadId: 'thread-1',
        parentMessageId: PARENT_MSG,
        body: 'hello',
        bodyFormat: 'markdown',
      } as never)
      .mockResolvedValueOnce({
        id: 'link-1',
        externalConversationId: 'conv-1',
        deliveryStatus: 'pending',
        channelPayload: null,
        channelMetadata: { replyToExternalId: 'attacker-controlled-snowflake' },
      } as never)
      .mockResolvedValueOnce({
        messageThreadId: 'thread-1',
        channelId: 'ch-1',
        externalConversationId: 'conv-1',
        externalThreadRef: 'discord-channel:999',
      } as never)
      .mockResolvedValueOnce({
        id: 'ch-1',
        isActive: true,
        providerKey: 'discord',
        channelType: 'chat',
        userId: 'u-1',
        credentialsRef: null,
        status: 'connected',
      } as never)
      .mockResolvedValueOnce({
        id: PARENT_EXTERNAL_ROW,
        externalMessageId: PARENT_SNOWFLAKE,
        conversationId: 'conv-1',
      } as never)
    const { ctx, adapter } = makeCtx({ threading: true })

    await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    const converted = adapter.convertOutbound.mock.calls[0][0] as { channelMetadata: Record<string, unknown> }
    expect(converted.channelMetadata.replyToExternalId).toBe(PARENT_SNOWFLAKE)
  })

  // The uncontested half of the case above. Merge order only settles the contest
  // when the hub actually resolved a parent; when it resolved nothing there is no
  // hub value to out-rank a caller-supplied key, so both reply-targeting keys are
  // stripped off the link metadata instead. Discord's converter accepts
  // `messageReferenceId` (it has to, to survive the convert→send double
  // conversion) and has always accepted `replyToExternalId`, so either one would
  // otherwise reach `body.message_reference` unvalidated.
  it.each([['messageReferenceId'], ['replyToExternalId']])(
    'strips a caller-supplied %s when the message is not a reply',
    async (key) => {
      primeFinds(null, { [key]: 'attacker-controlled-snowflake' })
      const { ctx, adapter } = makeCtx({ threading: true })

      await deliverOutboundMessageCommand.execute(
        { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
        ctx,
      )

      const converted = adapter.convertOutbound.mock.calls[0][0] as {
        channelMetadata: Record<string, unknown>
      }
      expect(converted.channelMetadata).not.toHaveProperty('messageReferenceId')
      expect(converted.channelMetadata).not.toHaveProperty('replyToExternalId')
    },
  )

  it('strips caller-supplied reply targeting when the parent does not resolve', async () => {
    // A real reply whose parent never reached this channel. The hub produces
    // nothing, so without stripping the caller's key would fill the gap.
    primeFinds(PARENT_MSG, { messageReferenceId: 'attacker-controlled-snowflake' })
    mockFindOne.mockResolvedValueOnce(null as never) // parent link — not on this channel
    const { ctx, adapter } = makeCtx({ threading: true })

    await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    const converted = adapter.convertOutbound.mock.calls[0][0] as {
      channelMetadata: Record<string, unknown>
    }
    expect(converted.channelMetadata).not.toHaveProperty('messageReferenceId')
    expect(converted.channelMetadata).not.toHaveProperty('replyToExternalId')
  })

  it('leaves unrelated caller metadata untouched while stripping reply targeting', async () => {
    // The strip is surgical: it removes the two reply-targeting keys and nothing
    // else, so `send-as-user`'s legitimate pass-through metadata still reaches
    // the adapter.
    primeFinds(null, { messageReferenceId: 'attacker-controlled-snowflake', allowedMentions: { parse: ['users'] } })
    const { ctx, adapter } = makeCtx({ threading: true })

    await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    const converted = adapter.convertOutbound.mock.calls[0][0] as {
      channelMetadata: Record<string, unknown>
    }
    expect(converted.channelMetadata).not.toHaveProperty('messageReferenceId')
    expect(converted.channelMetadata.allowedMentions).toEqual({ parse: ['users'] })
  })
})

// ── A sent message and its provider copy/replies share one conversation (Gmail) ──
describe('deliverOutboundMessageCommand: provider ids of the sent message', () => {
  const MSG = '550e8400-e29b-41d4-a716-446655440010'
  const TENANT = '550e8400-e29b-41d4-a716-446655440020'
  const ORG = '550e8400-e29b-41d4-a716-446655440030'

  type Row = Record<string, unknown>
  type DeliverCtx = Parameters<typeof deliverOutboundMessageCommand.execute>[1]
  type TestEm = {
    create: jest.Mock
    persist: jest.Mock
    flush: jest.Mock
    begin?: jest.Mock
    commit?: jest.Mock
    rollback?: jest.Mock
    execute?: jest.Mock
    getConnection?: () => { execute: jest.Mock }
    nativeUpdate: jest.Mock
    count: jest.Mock
    fork?: () => unknown
    transactional?: (callback: (tx: unknown) => Promise<unknown>) => Promise<unknown>
  }

  function statusOf(result: unknown): unknown {
    return (result as { status?: unknown }).status
  }

  function makeCtx(sendResult: Record<string, unknown>, convertedMetadata: Record<string, unknown> = {}) {
    const em: TestEm = {
      create: jest.fn((_entity: unknown, data: Row) => ({ ...data })),
      persist: jest.fn(),
      flush: jest.fn(async () => undefined),
      begin: jest.fn(async () => undefined),
      commit: jest.fn(async () => undefined),
      rollback: jest.fn(async () => undefined),
      getConnection: () => ({
        execute: jest.fn(async (sql: string) =>
          sql.includes('SELECT delivery_status') ? [{ delivery_status: 'pending' }] : [{ id: 'link-1' }],
        ),
      }),
      execute: jest.fn(async (sql: string) =>
        sql.includes('SELECT delivery_status') ? [{ delivery_status: 'pending' }] : [{ id: 'link-1' }],
      ),
      nativeUpdate: jest.fn(async () => 0),
      count: jest.fn(async () => 0),
    }
    em.fork = () => em
    em.transactional = (callback) => callback(em)
    const adapter = {
      providerKey: 'gmail',
      capabilities: {},
      convertOutbound: jest.fn(async () => ({ content: { text: 'hi' }, metadata: convertedMetadata })),
      sendMessage: jest.fn(async () => sendResult),
    }
    const ctx = {
      container: {
        resolve: (name: string) => {
          if (name === 'em') return em
          if (name === 'channelAdapterRegistry') return { get: () => adapter }
          if (name === 'integrationCredentialsService') return { resolve: async () => ({}) }
          if (name === 'integrationLogService') return { error: jest.fn() }
          throw new Error(`unexpected resolve: ${name}`)
        },
      },
    } as unknown as DeliverCtx
    return { ctx, em, adapter }
  }

  function primeFinds(mapping: Row, link: Row) {
    mockFindOne.mockReset()
    mockFindOne
      .mockResolvedValueOnce({ id: 'msg-1', threadId: 'thread-1', body: 'hello', bodyFormat: 'text' } as never)
      .mockResolvedValueOnce(link as never)
      .mockResolvedValueOnce(mapping as never)
      .mockResolvedValueOnce({
        id: 'ch-1',
        isActive: true,
        providerKey: 'gmail',
        channelType: 'email',
        userId: 'u-1',
        credentialsRef: null,
        status: 'connected',
      } as never)
  }

  function outboundMapping(): Row {
    return {
      id: 'map-1',
      messageThreadId: 'thread-1',
      channelId: 'ch-1',
      externalConversationId: 'conv-1',
      externalThreadRef: 'outbound:thread-1',
    }
  }

  function pendingLink(): Row {
    return { id: 'link-1', deliveryStatus: 'pending', channelPayload: { text: 'hello' }, channelMetadata: { to: ['client@example.com'] } }
  }

  beforeEach(() => {
    mockEmit.mockClear()
  })

  it('records the Message-ID the provider actually sent, not the client-built one', async () => {
    const link = pendingLink()
    const { ctx } = makeCtx(
      {
        status: 'sent',
        externalMessageId: '<client-built@gmail.com>',
        conversationId: 'gmail-thread:gm-thread-1',
        metadata: { messageId: 'CAJ+gmail-minted@mail.gmail.com', gmailMessageId: 'gm-1' },
      },
      { messageId: '<client-built@gmail.com>' },
    )
    primeFinds(outboundMapping(), link)
    mockFindOne.mockResolvedValueOnce(null as never)
    mockFindOne.mockResolvedValueOnce(null as never)

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    expect(statusOf(result)).toBe('delivered')
    expect((link.channelMetadata as Record<string, unknown>).messageId).toBe('CAJ+gmail-minted@mail.gmail.com')
  })

  it('keeps the converted Message-ID when the provider reports none', async () => {
    const link = pendingLink()
    const { ctx } = makeCtx(
      { status: 'sent', externalMessageId: '<client-built@gmail.com>' },
      { messageId: '<client-built@gmail.com>' },
    )
    primeFinds(outboundMapping(), link)

    await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    expect((link.channelMetadata as Record<string, unknown>).messageId).toBe('client-built@gmail.com')
  })

  it('re-keys the outbound placeholder conversation to the provider conversation id', async () => {
    const mapping = outboundMapping()
    const conversation: Row = { id: 'conv-1', channelId: 'ch-1', externalConversationId: 'outbound:thread-1' }
    const { ctx, em } = makeCtx({
      status: 'sent',
      externalMessageId: '<client-built@gmail.com>',
      conversationId: 'gmail-thread:gm-thread-1',
    })
    primeFinds(mapping, pendingLink())
    mockFindOne.mockResolvedValueOnce(conversation as never)
    mockFindOne.mockResolvedValueOnce(null as never)
    mockFindOne.mockResolvedValueOnce({ ...mapping } as never)

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    expect(statusOf(result)).toBe('delivered')
    expect(conversation.externalConversationId).toBe('gmail-thread:gm-thread-1')
    expect(mapping.externalThreadRef).toBe('gmail-thread:gm-thread-1')
    expect(em.flush).toHaveBeenCalledTimes(2)
  })

  it('leaves the placeholder alone when another conversation already owns the provider id', async () => {
    const mapping = outboundMapping()
    const conversation: Row = { id: 'conv-1', channelId: 'ch-1', externalConversationId: 'outbound:thread-1' }
    const link = pendingLink()
    const { ctx } = makeCtx({
      status: 'sent',
      externalMessageId: '<client-built@gmail.com>',
      conversationId: 'gmail-thread:gm-thread-1',
    })
    primeFinds(mapping, link)
    mockFindOne.mockResolvedValueOnce(conversation as never)
    mockFindOne.mockResolvedValueOnce({ id: 'conv-2', externalConversationId: 'gmail-thread:gm-thread-1' } as never)

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    expect(statusOf(result)).toBe('delivered')
    expect(conversation.externalConversationId).toBe('outbound:thread-1')
    expect(mapping.externalThreadRef).toBe('outbound:thread-1')
    expect((link.channelMetadata as Record<string, unknown>).providerConversationId).toBe('gmail-thread:gm-thread-1')
  })

  it('does not touch a conversation that already carries a provider id', async () => {
    const mapping = { ...outboundMapping(), externalThreadRef: 'gmail-thread:gm-thread-0' }
    const { ctx } = makeCtx({
      status: 'sent',
      externalMessageId: '<client-built@gmail.com>',
      conversationId: 'gmail-thread:gm-thread-1',
    })
    primeFinds(mapping, pendingLink())
    const findsBefore = mockFindOne.mock.calls.length

    await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    expect(mapping.externalThreadRef).toBe('gmail-thread:gm-thread-0')
    expect(mockFindOne.mock.calls.length - findsBefore).toBe(4)
  })

  it('reports the send as delivered when re-keying fails', async () => {
    const link = pendingLink()
    const { ctx, em } = makeCtx({
      status: 'sent',
      externalMessageId: '<client-built@gmail.com>',
      conversationId: 'gmail-thread:gm-thread-1',
    })
    primeFinds(outboundMapping(), link)
    mockFindOne.mockRejectedValueOnce(new Error('db blip'))

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    expect(statusOf(result)).toBe('delivered')
    expect(link.deliveryStatus).toBe('sent')
    expect(em.flush).toHaveBeenCalled()
    expect(mockEmit).toHaveBeenCalledWith(
      'communication_channels.message.sent',
      expect.objectContaining({ messageId: 'msg-1' }),
      expect.anything(),
    )
  })
  it('treats an inbound insert racing the re-key as a conflict, without failing the delivery', async () => {
    const reportError = jest.fn()
    registerTelemetryRuntime({ reportError } as unknown as TelemetryRuntime)
    const mapping = outboundMapping()
    const parentEm: TestEm = {
      create: jest.fn((_entity: unknown, data: Row) => ({ ...data })),
      persist: jest.fn(),
      flush: jest.fn(async () => undefined),
      begin: jest.fn(async () => undefined),
      commit: jest.fn(async () => undefined),
      rollback: jest.fn(async () => undefined),
      getConnection: () => ({
        execute: jest.fn(async (sql: string) =>
          sql.includes('SELECT delivery_status') ? [{ delivery_status: 'pending' }] : [{ id: 'link-1' }],
        ),
      }),
      execute: jest.fn(async (sql: string) =>
        sql.includes('SELECT delivery_status') ? [{ delivery_status: 'pending' }] : [{ id: 'link-1' }],
      ),
      nativeUpdate: jest.fn(async () => 0),
      count: jest.fn(async () => 0),
    }
    const adoptionFork: Pick<TestEm, 'flush' | 'transactional'> = {
      flush: jest.fn(async () => {
        throw Object.assign(
          new Error('duplicate key value violates unique constraint "external_conversations_channel_external_uq"'),
          { code: '23505' },
        )
      }),
    }
    adoptionFork.transactional = (callback) => callback(adoptionFork)
    parentEm.fork = jest.fn().mockReturnValueOnce(parentEm).mockReturnValueOnce(adoptionFork)
    const adapter = {
      providerKey: 'gmail',
      capabilities: {},
      convertOutbound: jest.fn(async () => ({ content: { text: 'hi' }, metadata: {} })),
      sendMessage: jest.fn(async () => ({
        status: 'sent',
        externalMessageId: '<client-built@gmail.com>',
        conversationId: 'gmail-thread:gm-thread-1',
      })),
    }
    const ctx = {
      container: {
        resolve: (name: string) => {
          if (name === 'em') return parentEm
          if (name === 'channelAdapterRegistry') return { get: () => adapter }
          if (name === 'integrationCredentialsService') return { resolve: async () => ({}) }
          if (name === 'integrationLogService') return { error: jest.fn() }
          throw new Error(`unexpected resolve: ${name}`)
        },
      },
    } as unknown as DeliverCtx
    const link = pendingLink()
    primeFinds(mapping, link)
    mockFindOne.mockResolvedValueOnce({ id: 'conv-1', channelId: 'ch-1', externalConversationId: 'outbound:thread-1' } as never)
    mockFindOne.mockResolvedValueOnce(null as never)
    mockFindOne.mockResolvedValueOnce({ ...mapping } as never)

    try {
      const result = await deliverOutboundMessageCommand.execute(
        { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
        ctx,
      )

      expect(statusOf(result)).toBe('delivered')
      expect(link.deliveryStatus).toBe('sent')
      expect(adoptionFork.flush).toHaveBeenCalledTimes(1)
      expect(parentEm.flush).toHaveBeenCalledTimes(1)
      expect(mapping.externalThreadRef).toBe('outbound:thread-1')
      expect(reportError).not.toHaveBeenCalled()
      expect(mockEmit).toHaveBeenCalledWith(
        'communication_channels.message.sent',
        expect.objectContaining({ messageId: 'msg-1' }),
        expect.anything(),
      )
    } finally {
      resetTelemetryRuntime()
    }
  })

  describe('re-keying failure telemetry', () => {
    const reportError = jest.fn()

    function registerRuntime(report: TelemetryRuntime['reportError']) {
      registerTelemetryRuntime({ reportError: report } as unknown as TelemetryRuntime)
    }

    afterEach(() => {
      resetTelemetryRuntime()
      reportError.mockReset()
    })

    async function deliverWithFailingRekey(error: Error) {
      const link = pendingLink()
      const { ctx } = makeCtx({
        status: 'sent',
        externalMessageId: '<client-built@gmail.com>',
        conversationId: 'gmail-thread:gm-thread-1',
      })
      primeFinds(outboundMapping(), link)
      mockFindOne.mockRejectedValueOnce(error)
      const result = await deliverOutboundMessageCommand.execute(
        { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
        ctx,
      )
      return { result, link }
    }

    it('reports a re-keying failure to telemetry with a stable code', async () => {
      registerRuntime(reportError)
      const error = new Error('db blip')

      const { result } = await deliverWithFailingRekey(error)

      expect(statusOf(result)).toBe('delivered')
      expect(reportError).toHaveBeenCalledTimes(1)
      expect(reportError).toHaveBeenCalledWith(error, {
        module: 'communication_channels',
        code: 'communication_channels.provider_conversation_adoption_failed',
        attributes: { messageId: 'msg-1', channelId: 'ch-1' },
      })
    })

    it('keeps the send delivered when the telemetry runtime itself throws', async () => {
      registerRuntime(() => {
        throw new Error('telemetry down')
      })

      const { result, link } = await deliverWithFailingRekey(new Error('db blip'))

      expect(statusOf(result)).toBe('delivered')
      expect(link.deliveryStatus).toBe('sent')
    })

    it('reports nothing when re-keying succeeds', async () => {
      registerRuntime(reportError)
      const { ctx } = makeCtx({
        status: 'sent',
        externalMessageId: '<client-built@gmail.com>',
        conversationId: 'gmail-thread:gm-thread-1',
      })
      primeFinds(outboundMapping(), pendingLink())
      mockFindOne.mockResolvedValueOnce({ id: 'conv-1', channelId: 'ch-1', externalConversationId: 'outbound:thread-1' } as never)
      mockFindOne.mockResolvedValueOnce(null as never)
      mockFindOne.mockResolvedValueOnce(outboundMapping() as never)

      await deliverOutboundMessageCommand.execute(
        { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
        ctx,
      )

      expect(reportError).not.toHaveBeenCalled()
    })
  })
})

// ── #9077: redelivery send claim, persistence lock, and providerMessageId ──
describe('deliverOutboundMessageCommand — redelivery claim and providerMessageId (#9077)', () => {
  const MSG = '550e8400-e29b-41d4-a716-446655440010'
  const TENANT = '550e8400-e29b-41d4-a716-446655440020'
  const ORG = '550e8400-e29b-41d4-a716-446655440030'

  type LinkRow = {
    id: string
    deliveryStatus: string
    externalMessageId: string | null
    channelPayload: Record<string, unknown> | null
    channelMetadata: Record<string, unknown> | null
  }

  function deferred() {
    let resolve: () => void = () => undefined
    const promise = new Promise<void>((done) => {
      resolve = done
    })
    return { promise, resolve }
  }

  function createAtomicFixture(options: {
    initialLink: LinkRow
    sendMessage: () => Promise<Record<string, unknown>>
    channelStatus?: string
    failPersistWith?: Error
  }) {
    const LINK_ID = options.initialLink.id
    const CHANNEL_ID = '550e8400-e29b-41d4-a716-446655440050'
    const row = options.initialLink
    const createdExternalMessages: Array<Record<string, unknown>> = []
    const channel = {
      id: CHANNEL_ID,
      isActive: true,
      providerKey: 'gmail',
      channelType: 'email',
      userId: 'u-1',
      credentialsRef: null,
      status: options.channelStatus ?? 'connected',
    }
    const mapping = {
      id: 'map-1',
      messageThreadId: 'thread-1',
      channelId: CHANNEL_ID,
      externalConversationId: 'conv-1',
      externalThreadRef: 'gmail-thread:gm-1',
    }
    const message = { id: MSG, threadId: 'thread-1', body: 'hello', bodyFormat: 'text' }

    const lockDeliveredStatuses = ['queued', 'sent', 'delivered', 'read']
    const makeEm = () => {
      const pending: Array<{ entity: unknown; data: Record<string, unknown> }> = []
      let snapshot: LinkRow | null = null
      const em: any = {
        create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
          const obj = { ...data }
          pending.push({ entity, data: obj })
          return obj
        }),
        persist: jest.fn(),
        begin: jest.fn(async () => {
          snapshot = structuredClone(row)
        }),
        commit: jest.fn(async () => {
          snapshot = null
        }),
        rollback: jest.fn(async () => {
          pending.length = 0
          if (snapshot) {
            Object.assign(row, snapshot)
            snapshot = null
          }
        }),
        flush: jest.fn(async () => {
          if (options.failPersistWith) throw options.failPersistWith
          for (const item of pending.splice(0)) {
            if (item.entity === ExternalMessage) createdExternalMessages.push(item.data)
          }
        }),
        nativeUpdate: jest.fn(async () => 0),
        count: jest.fn(async () => 0),
        execute: jest.fn(async (sql: string, params: unknown[] = []) => {
          if (sql.includes('SELECT delivery_status')) {
            return [{ delivery_status: row.deliveryStatus }]
          }
          if (sql.includes("channel_metadata->>'lastError' IS DISTINCT FROM 'delivery_outcome_unknown'") &&
            row.deliveryStatus === 'failed' && row.channelMetadata?.lastError === 'delivery_outcome_unknown') return []
          if (sql.includes("SET delivery_status = 'pending'")) {
            const [claimToken, expiresAtIso, , , , , nowIso] = params as string[]
            const meta = row.channelMetadata ?? {}
            const currentExpiry = typeof meta.deliveryClaimExpiresAt === 'string'
              ? meta.deliveryClaimExpiresAt
              : null
            const canClaim =
              (row.deliveryStatus === 'pending' || row.deliveryStatus === 'failed') &&
              (currentExpiry === null || currentExpiry <= nowIso)
            if (!canClaim) return []
            row.deliveryStatus = 'pending'
            row.channelMetadata = {
              ...meta,
              deliveryClaimToken: claimToken,
              deliveryClaimExpiresAt: expiresAtIso,
            }
            return [{ id: row.id }]
          }
          if (sql.includes("SET delivery_status = ?::text") || sql.includes("SET delivery_status = 'failed'")) {
            const hasStatusParam = sql.includes('SET delivery_status = ?::text')
            const targetStatus = hasStatusParam ? ((params[0] as string) ?? 'failed') : 'failed'
            const offset = hasStatusParam ? 1 : 0
            const [metadataJson, , , , , claimToken, , nullClaimCheck, nowIso] = params.slice(offset) as Array<string | null>
            if (lockDeliveredStatuses.includes(row.deliveryStatus)) return []
            const meta = row.channelMetadata ?? {}
            const storedToken = typeof meta.deliveryClaimToken === 'string' ? meta.deliveryClaimToken : null
            const currentExpiry = typeof meta.deliveryClaimExpiresAt === 'string'
              ? meta.deliveryClaimExpiresAt
              : null
            const matches =
              (claimToken !== null && storedToken === claimToken) ||
              (nullClaimCheck === null && (currentExpiry === null || currentExpiry <= (nowIso ?? '')))
            if (!matches) return []
            row.deliveryStatus = targetStatus
            row.channelMetadata = JSON.parse(metadataJson ?? '{}') as Record<string, unknown>
            return [{ id: row.id }]
          }
          return []
        }),
      }
      em.fork = () => makeEm()
      em.transactional = (cb: (tx: unknown) => Promise<unknown>) => cb(em)
      return em
    }

    const adapter = {
      providerKey: 'gmail',
      capabilities: {},
      convertOutbound: jest.fn(async (input: { channelMetadata: Record<string, unknown> }) => ({
        content: { text: 'hello' },
        metadata: { ...input.channelMetadata, messageId: '<client-built@gmail.com>' },
      })),
      sendMessage: jest.fn(options.sendMessage),
    }

    const makeCtx = () => {
      const em = makeEm()
      return {
        container: {
          resolve: (name: string) => {
            if (name === 'em') return em
            if (name === 'channelAdapterRegistry') return { get: () => adapter }
            if (name === 'integrationCredentialsService') return { resolve: async () => ({}) }
            if (name === 'integrationLogService') return { error: jest.fn() }
            throw new Error(`unexpected resolve: ${name}`)
          },
        },
      } as never
    }

    mockFindOne.mockReset()
    mockFindOne.mockImplementation((async (_em: unknown, _entity: unknown, where: Record<string, unknown>) => {
      if ('threadId' in where || where.id === MSG) return message
      if ('messageId' in where && where.messageId === message.id) return row
      if ('messageThreadId' in where) return mapping
      if (where.id === CHANNEL_ID) return channel
      return null
    }) as never)

    return { row, channel, adapter, createdExternalMessages, makeCtx, LINK_ID }
  }

  beforeEach(() => {
    mockEmit.mockClear()
  })

  it('sends only once when two deliveries of the same pending job overlap during read-back', async () => {
    const readBackStarted = deferred()
    const releaseReadBack = deferred()
    let sendCount = 0
    const fixture = createAtomicFixture({
      initialLink: {
        id: 'link-1',
        deliveryStatus: 'pending',
        externalMessageId: null,
        channelPayload: { text: 'hello' },
        channelMetadata: { to: ['bob@example.com'] },
      },
      sendMessage: async () => {
        sendCount += 1
        readBackStarted.resolve()
        await releaseReadBack.promise
        return {
          status: 'sent',
          externalMessageId: '<client-built@gmail.com>',
          conversationId: 'gmail-thread:gm-1',
          metadata: {
            gmailMessageId: 'gm-msg-1',
            providerMessageId: 'gm-msg-1',
            messageId: 'gmail-minted-1@mail.gmail.com',
          },
        }
      },
    })

    const first = deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      fixture.makeCtx(),
    )
    await readBackStarted.promise

    const second = await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      fixture.makeCtx(),
    )
    releaseReadBack.resolve()
    const firstResult = await first

    expect(sendCount).toBe(1)
    expect(second).toEqual({ status: 'already_delivered', messageId: MSG, channelLinkId: 'link-1' })
    expect(firstResult).toMatchObject({ status: 'delivered', messageId: MSG, channelLinkId: 'link-1' })
    expect(fixture.createdExternalMessages).toHaveLength(1)
    expect(fixture.row.deliveryStatus).toBe('sent')
    expect(fixture.row.channelMetadata).toMatchObject({
      messageId: 'gmail-minted-1@mail.gmail.com',
      providerMessageId: 'gm-msg-1',
    })
    expect(fixture.row.channelMetadata).not.toHaveProperty('deliveryClaimToken')
    expect(fixture.row.channelMetadata).not.toHaveProperty('deliveryClaimExpiresAt')
    expect(fixture.adapter.convertOutbound.mock.calls[0][0].channelMetadata).not.toHaveProperty('deliveryClaimToken')
    expect(fixture.adapter.convertOutbound.mock.calls[0][0].channelMetadata).not.toHaveProperty('deliveryClaimExpiresAt')
  })

  it('reclaims an expired send claim so a retry after a stalled worker still delivers', async () => {
    const fixture = createAtomicFixture({
      initialLink: {
        id: 'link-1',
        deliveryStatus: 'pending',
        externalMessageId: null,
        channelPayload: { text: 'hello' },
        channelMetadata: {
          to: ['bob@example.com'],
          deliveryClaimToken: 'stale-token',
          deliveryClaimExpiresAt: '2020-01-01T00:00:00.000Z',
        },
      },
      sendMessage: async () => ({
        status: 'sent',
        externalMessageId: '<client-built@gmail.com>',
        conversationId: 'gmail-thread:gm-1',
        metadata: { gmailMessageId: 'gm-msg-expired', providerMessageId: 'gm-msg-expired' },
      }),
    })

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      fixture.makeCtx(),
    )

    expect(result).toMatchObject({ status: 'delivered' })
    expect(fixture.adapter.sendMessage).toHaveBeenCalledTimes(1)
    expect(fixture.row.channelMetadata).toMatchObject({
      messageId: 'client-built@gmail.com',
      providerMessageId: 'gm-msg-expired',
    })
    expect(fixture.row.channelMetadata).not.toHaveProperty('deliveryClaimToken')
    expect(fixture.row.channelMetadata).not.toHaveProperty('deliveryClaimExpiresAt')
  })

  it('keeps an ambiguous outcome when an overlapping conversion fails before claiming the link', async () => {
    const fixture = createAtomicFixture({
      initialLink: {
        id: 'link-1',
        deliveryStatus: 'pending',
        externalMessageId: null,
        channelPayload: { text: 'hello' },
        channelMetadata: { to: ['bob@example.com'] },
      },
      sendMessage: async () => ({ status: 'failed', error: 'delivery_outcome_unknown', transient: false }),
    })
    const conversionStarted = deferred()
    const finishConversion = deferred()
    fixture.adapter.convertOutbound.mockImplementationOnce(async () => {
      conversionStarted.resolve()
      await finishConversion.promise
      throw new Error('connection timed out')
    })
    const deliver = () => deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } }, fixture.makeCtx(),
    )
    const pending = deliver()
    await conversionStarted.promise
    await expect(deliver()).resolves.toMatchObject({ status: 'failed', error: 'delivery_outcome_unknown' })
    finishConversion.resolve()
    await expect(pending).resolves.toMatchObject({ status: 'already_delivered' })
    await expect(deliver()).resolves.toMatchObject({ status: 'not_due' })
    expect(fixture.row.channelMetadata?.lastError).toBe('delivery_outcome_unknown')
    expect(fixture.adapter.sendMessage).toHaveBeenCalledTimes(1)
  })

  it('does not let a failing loser overwrite a winner that already marked the link sent', async () => {
    const fixture = createAtomicFixture({
      initialLink: {
        id: 'link-1',
        deliveryStatus: 'pending',
        externalMessageId: null,
        channelPayload: { text: 'hello' },
        channelMetadata: { to: ['bob@example.com'] },
      },
      sendMessage: async () => {
        fixture.row.deliveryStatus = 'sent'
        fixture.row.externalMessageId = 'winner-ext'
        fixture.row.channelMetadata = { messageId: 'winner-msg-id', providerMessageId: 'gm-winner' }
        return { status: 'failed', externalMessageId: '', error: '401 Unauthorized' }
      },
    })

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      fixture.makeCtx(),
    )

    expect(result).toEqual({ status: 'already_delivered', messageId: MSG, channelLinkId: 'link-1' })
    expect(fixture.row.deliveryStatus).toBe('sent')
    expect(fixture.row.channelMetadata).toEqual({ messageId: 'winner-msg-id', providerMessageId: 'gm-winner' })
    expect(fixture.channel.status).toBe('connected')
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('skips creating a second ExternalMessage when persistAcceptedDelivery sees the link already delivered', async () => {
    const fixture = createAtomicFixture({
      initialLink: {
        id: 'link-1',
        deliveryStatus: 'pending',
        externalMessageId: null,
        channelPayload: { text: 'hello' },
        channelMetadata: { to: ['bob@example.com'] },
      },
      sendMessage: async () => {
        fixture.row.deliveryStatus = 'sent'
        fixture.row.externalMessageId = 'winner-ext'
        fixture.row.channelMetadata = { messageId: 'winner-msg-id', providerMessageId: 'gm-winner' }
        return {
          status: 'sent',
          externalMessageId: '<loser-client@gmail.com>',
          conversationId: 'gmail-thread:gm-2',
          metadata: { messageId: 'loser-minted@mail.gmail.com', providerMessageId: 'gm-loser' },
        }
      },
    })

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      fixture.makeCtx(),
    )

    expect(result).toEqual({ status: 'already_delivered', messageId: MSG, channelLinkId: 'link-1' })
    expect(fixture.createdExternalMessages).toHaveLength(0)
    expect(fixture.row.channelMetadata).toEqual({ messageId: 'winner-msg-id', providerMessageId: 'gm-winner' })
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('carries providerMessageId on AcceptedOutboundPersistenceError and drops invalid whitespace values', async () => {
    const dbFailure = new Error('connection reset')
    const LINK_UUID = '550e8400-e29b-41d4-a716-446655440040'
    const valid = createAtomicFixture({
      initialLink: {
        id: LINK_UUID,
        deliveryStatus: 'pending',
        externalMessageId: null,
        channelPayload: { text: 'hello' },
        channelMetadata: { to: ['bob@example.com'] },
      },
      failPersistWith: dbFailure,
      sendMessage: async () => ({
        status: 'sent',
        externalMessageId: '<client-built@gmail.com>',
        conversationId: 'gmail-thread:gm-1',
        metadata: { providerMessageId: 'gm-msg-500' },
      }),
    })

    const validErr = await deliverOutboundMessageCommand
      .execute({ messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never, valid.makeCtx())
      .then(() => null, (err: unknown) => err)

    expect(validErr).toBeInstanceOf(AcceptedOutboundPersistenceError)
    expect((validErr as AcceptedOutboundPersistenceError).receipt).toMatchObject({
      providerMessageId: 'gm-msg-500',
    })
    expect(valid.row.channelMetadata).toHaveProperty('deliveryClaimToken')

    const invalid = createAtomicFixture({
      initialLink: {
        id: LINK_UUID,
        deliveryStatus: 'pending',
        externalMessageId: null,
        channelPayload: { text: 'hello' },
        channelMetadata: { to: ['bob@example.com'] },
      },
      failPersistWith: dbFailure,
      sendMessage: async () => ({
        status: 'sent',
        externalMessageId: '<client-built@gmail.com>',
        conversationId: 'gmail-thread:gm-1',
        metadata: { providerMessageId: 'bad id with spaces' },
      }),
    })

    const invalidErr = await deliverOutboundMessageCommand
      .execute({ messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never, invalid.makeCtx())
      .then(() => null, (err: unknown) => err)

    expect(invalidErr).toBeInstanceOf(AcceptedOutboundPersistenceError)
    expect((invalidErr as AcceptedOutboundPersistenceError).receipt).toBeDefined()
    expect((invalidErr as AcceptedOutboundPersistenceError).receipt?.providerMessageId).toBeUndefined()
  })
})

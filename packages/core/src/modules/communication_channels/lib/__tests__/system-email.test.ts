import React from 'react'
import { asValue, createContainer } from 'awilix'
import { isSystemEmailTransportConfigured, sendSystemEmail } from '../system-email'
import type { ChannelAdapter } from '../adapter'
import { registerSystemEmailProviderConfigResolver } from '../system-email-provider-config'

const enqueueSystemEmailDeliveryMock = jest.fn(async () => 'delivery-1')
jest.mock('../system-email-queue', () => ({
  enqueueSystemEmailDelivery: (...args: unknown[]) => enqueueSystemEmailDeliveryMock(...args),
}))

type ContainerOptions = {
  fork: Record<string, unknown>
  sendMessage: jest.Mock
  credentials?: Record<string, unknown> | null
  convertOutbound?: jest.Mock
}

function buildContainer({ fork, sendMessage, credentials, convertOutbound }: ContainerOptions) {
  const adapter = {
    providerKey: 'test-email',
    channelType: 'email',
    capabilities: {} as ChannelAdapter['capabilities'],
    convertOutbound: convertOutbound ?? jest.fn().mockResolvedValue({
      content: { text: 'Hello', bodyFormat: 'text' },
      metadata: { to: ['user@example.com'], subject: 'Hello', from: 'from@example.com' },
    }),
    sendMessage,
    normalizeInbound: jest.fn(),
    verifyWebhook: jest.fn(),
    getStatus: jest.fn(),
  } satisfies ChannelAdapter

  const container = createContainer()
  container.register({
    em: asValue({ fork: () => fork }),
    channelAdapterRegistry: asValue({ get: () => adapter }),
  })
  if (credentials !== undefined) {
    container.register({
      integrationCredentialsService: asValue({ resolve: jest.fn().mockResolvedValue(credentials) }),
    })
  }
  return container
}

describe('sendSystemEmail', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      SYSTEM_EMAIL_PROVIDER: 'test-email',
      EMAIL_FROM: 'from@example.com',
    }
    registerSystemEmailProviderConfigResolver({
      providerKey: 'test-email',
      isConfigured: () => true,
      resolveCredentials: ({ fromAddress }) => ({ token: 'test-token', fromAddress }),
    })
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('uses the communications hub adapter registry for pre-tenant system email', async () => {
    const convertOutbound = jest.fn().mockResolvedValue({
      content: { html: '<div>Hello</div>', text: 'Hello', bodyFormat: 'html' },
      metadata: {
        to: ['user@example.com'],
        subject: 'Hello',
        from: 'from@example.com',
      },
    })
    const sendMessage = jest.fn().mockResolvedValue({
      externalMessageId: 'email-1',
      status: 'sent',
    })
    const adapter = {
      providerKey: 'test-email',
      channelType: 'email',
      capabilities: {} as ChannelAdapter['capabilities'],
      convertOutbound,
      sendMessage,
      normalizeInbound: jest.fn(),
      verifyWebhook: jest.fn(),
      getStatus: jest.fn(),
    } satisfies ChannelAdapter
    const container = {
      resolve(name: string) {
        if (name === 'em') return { fork: () => ({}) }
        if (name === 'channelAdapterRegistry') return { get: () => adapter }
        throw new Error(`[internal] unexpected dependency ${name}`)
      },
    }

    const result = await sendSystemEmail(container as never, {
      to: 'user@example.com',
      subject: 'Hello',
      from: 'from@example.com',
      react: React.createElement('div', null, 'Hello'),
    })

    expect(result).toEqual({
      accepted: ['user@example.com'],
      rejected: [],
      status: 'sent',
      providerKey: 'test-email',
      externalMessageId: 'email-1',
    })
    expect(convertOutbound).toHaveBeenCalledWith(expect.objectContaining({
      bodyFormat: 'html',
      channelMetadata: expect.objectContaining({
        to: 'user@example.com',
        subject: 'Hello',
        from: 'from@example.com',
      }),
    }))
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      credentials: { token: 'test-token', fromAddress: 'from@example.com' },
      scope: { tenantId: 'system', organizationId: 'system' },
    }))
  })

  it('does not fall back to a channel from another organization', async () => {
    const findOne = jest
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        providerKey: 'test-email',
        channelType: 'email',
        organizationId: 'other-org',
        isActive: true,
        status: 'connected',
      })
    const sendMessage = jest.fn().mockResolvedValue({ externalMessageId: 'email-1', status: 'sent' })
    const container = buildContainer({
      fork: { findOne },
      sendMessage,
      credentials: null,
    })

    await sendSystemEmail(container as never, {
      to: 'user@example.com',
      subject: 'Hello',
      from: 'from@example.com',
      text: 'Hello',
      tenantId: 'tenant-1',
      organizationId: null,
    })

    // Only the caller's own organization is probed — the `other-org` row on the second mocked call is
    // never reached, so it can never be borrowed.
    expect(findOne).toHaveBeenCalledTimes(1)
    expect(findOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: null,
        userId: null,
      }),
      undefined,
    )
    // With no channel of its own the send uses the instance-wide environment credentials rather than
    // another organization's.
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      credentials: { token: 'test-token', fromAddress: 'from@example.com' },
    }))
  })

  describe('upgrade path (issue #5010)', () => {
    it.each([
      { reason: 'the credential store is empty', credentials: null },
      { reason: 'integrations is disabled', credentials: undefined },
    ])('uses environment credentials when the tenant has no channel and $reason', async ({ credentials }) => {
      const findOne = jest.fn().mockResolvedValue(null)
      const sendMessage = jest.fn().mockResolvedValue({ externalMessageId: 'email-1', status: 'sent' })
      const container = buildContainer({ fork: { findOne }, sendMessage, credentials })

      await sendSystemEmail(container as never, {
        to: 'user@example.com',
        subject: 'Hello',
        from: 'from@example.com',
        text: 'Hello',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })

      expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        credentials: { token: 'test-token', fromAddress: 'from@example.com' },
        scope: { tenantId: 'tenant-1', organizationId: 'org-1' },
      }))
    })

    it('fails closed when no channel exists and the environment is not configured either', async () => {
      registerSystemEmailProviderConfigResolver({
        providerKey: 'test-email',
        isConfigured: () => false,
        resolveCredentials: ({ fromAddress }) => ({ fromAddress }),
      })
      const container = buildContainer({
        fork: { findOne: jest.fn().mockResolvedValue(null) },
        sendMessage: jest.fn(),
        credentials: null,
      })

      await expect(sendSystemEmail(container as never, {
        to: 'user@example.com',
        subject: 'Hello',
        from: 'from@example.com',
        text: 'Hello',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })).rejects.toThrow('SYSTEM_EMAIL_CHANNEL_NOT_CONFIGURED')
    })

    it('prefers tenant credentials saved through the integrations admin UI over environment ones', async () => {
      const persist = jest.fn().mockReturnValue({ flush: jest.fn() })
      const sendMessage = jest.fn().mockResolvedValue({ externalMessageId: 'email-1', status: 'sent' })
      const container = buildContainer({
        fork: { findOne: jest.fn().mockResolvedValue(null), create: jest.fn(), persist, flush: jest.fn() },
        sendMessage,
        credentials: { apiKey: 'tenant-key', fromAddress: 'tenant@example.com' },
      })

      await sendSystemEmail(container as never, {
        to: 'user@example.com',
        subject: 'Hello',
        from: 'from@example.com',
        text: 'Hello',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })

      expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        credentials: { apiKey: 'tenant-key', fromAddress: 'tenant@example.com' },
      }))
      // The admin UI stores credentials but has no hook to create the Hub channel, so the send
      // repairs it — otherwise the integration page stays permanently disconnected.
      expect(persist).toHaveBeenCalled()
    })

    it('sends from the tenant sender when the caller only inherited the instance default', async () => {
      const convertOutbound = jest.fn().mockResolvedValue({
        content: { text: 'Hello', bodyFormat: 'text' },
        metadata: { to: ['user@example.com'], subject: 'Hello', from: 'tenant@example.com' },
      })
      const container = buildContainer({
        fork: { findOne: jest.fn().mockResolvedValue(null), create: jest.fn(), persist: jest.fn(), flush: jest.fn() },
        sendMessage: jest.fn().mockResolvedValue({ externalMessageId: 'email-1', status: 'sent' }),
        credentials: { apiKey: 'tenant-key', fromAddress: 'tenant@example.com' },
        convertOutbound,
      })

      await sendSystemEmail(container as never, {
        to: 'user@example.com',
        subject: 'Hello',
        from: 'from@example.com',
        fromIsInstanceDefault: true,
        text: 'Hello',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })

      expect(convertOutbound).toHaveBeenCalledWith(expect.objectContaining({
        channelMetadata: expect.objectContaining({ from: 'tenant@example.com' }),
      }))
    })

    it('keeps a sender the caller chose explicitly', async () => {
      const convertOutbound = jest.fn().mockResolvedValue({
        content: { text: 'Hello', bodyFormat: 'text' },
        metadata: { to: ['user@example.com'], subject: 'Hello', from: 'chosen@example.com' },
      })
      const container = buildContainer({
        fork: { findOne: jest.fn().mockResolvedValue(null), create: jest.fn(), persist: jest.fn(), flush: jest.fn() },
        sendMessage: jest.fn().mockResolvedValue({ externalMessageId: 'email-1', status: 'sent' }),
        credentials: { apiKey: 'tenant-key', fromAddress: 'tenant@example.com' },
        convertOutbound,
      })

      await sendSystemEmail(container as never, {
        to: 'user@example.com',
        subject: 'Hello',
        from: 'chosen@example.com',
        text: 'Hello',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })

      expect(convertOutbound).toHaveBeenCalledWith(expect.objectContaining({
        channelMetadata: expect.objectContaining({ from: 'chosen@example.com' }),
      }))
    })

    it('keeps the instance default when the tenant stored no sender of its own', async () => {
      const convertOutbound = jest.fn().mockResolvedValue({
        content: { text: 'Hello', bodyFormat: 'text' },
        metadata: { to: ['user@example.com'], subject: 'Hello', from: 'from@example.com' },
      })
      const container = buildContainer({
        fork: { findOne: jest.fn().mockResolvedValue(null), create: jest.fn(), persist: jest.fn(), flush: jest.fn() },
        sendMessage: jest.fn().mockResolvedValue({ externalMessageId: 'email-1', status: 'sent' }),
        credentials: { apiKey: 'tenant-key' },
        convertOutbound,
      })

      await sendSystemEmail(container as never, {
        to: 'user@example.com',
        subject: 'Hello',
        from: 'from@example.com',
        fromIsInstanceDefault: true,
        text: 'Hello',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })

      expect(convertOutbound).toHaveBeenCalledWith(expect.objectContaining({
        channelMetadata: expect.objectContaining({ from: 'from@example.com' }),
      }))
    })

    it.each([
      { reason: 'the credential store is empty', credentials: null },
      { reason: 'integrations is disabled', credentials: undefined },
    ])('fails closed when the tenant has a channel and $reason', async ({ credentials }) => {
      const channel = {
        providerKey: 'test-email',
        channelType: 'email',
        organizationId: 'org-1',
        isActive: true,
        status: 'connected',
      }
      const sendMessage = jest.fn()
      const container = buildContainer({
        fork: { findOne: jest.fn().mockResolvedValue(channel) },
        sendMessage,
        credentials,
      })

      await expect(sendSystemEmail(container as never, {
        to: 'user@example.com',
        subject: 'Hello',
        from: 'from@example.com',
        text: 'Hello',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })).rejects.toThrow('SYSTEM_EMAIL_CREDENTIALS_NOT_CONFIGURED')
      expect(sendMessage).not.toHaveBeenCalled()
    })
  })

  it('fails closed when tenant credential resolution fails', async () => {
    const adapter = { providerKey: 'test-email' } as ChannelAdapter
    const channel = {
      providerKey: 'test-email',
      channelType: 'email',
      organizationId: 'org-1',
      isActive: true,
      status: 'connected',
    }
    const container = {
      resolve(name: string) {
        if (name === 'em') return { fork: () => ({ findOne: jest.fn().mockResolvedValue(channel) }) }
        if (name === 'channelAdapterRegistry') return { get: () => adapter }
        if (name === 'integrationCredentialsService') {
          return { resolve: jest.fn().mockRejectedValue(new Error('credential store unavailable')) }
        }
        throw new Error(`[internal] unexpected dependency ${name}`)
      },
    }

    await expect(sendSystemEmail(container as never, {
      to: 'user@example.com',
      subject: 'Hello',
      from: 'from@example.com',
      text: 'Hello',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })).rejects.toThrow('credential store unavailable')
  })

  it('rejects missing tenant credentials instead of using environment credentials', async () => {
    const adapter = { providerKey: 'test-email' } as ChannelAdapter
    const channel = {
      providerKey: 'test-email',
      channelType: 'email',
      organizationId: 'org-1',
      isActive: true,
      status: 'connected',
    }
    const container = {
      resolve(name: string) {
        if (name === 'em') return { fork: () => ({ findOne: jest.fn().mockResolvedValue(channel) }) }
        if (name === 'channelAdapterRegistry') return { get: () => adapter }
        if (name === 'integrationCredentialsService') return { resolve: jest.fn().mockResolvedValue(null) }
        throw new Error(`[internal] unexpected dependency ${name}`)
      },
    }

    await expect(sendSystemEmail(container as never, {
      to: 'user@example.com',
      subject: 'Hello',
      from: 'from@example.com',
      text: 'Hello',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })).rejects.toThrow('SYSTEM_EMAIL_CREDENTIALS_NOT_CONFIGURED')
  })

  describe('SYSTEM_EMAIL_CHANNEL_ID pin', () => {
    it('keeps the organization boundary the unpinned lookup enforces', async () => {
      process.env.SYSTEM_EMAIL_CHANNEL_ID = 'pinned-channel'
      const findOne = jest.fn().mockResolvedValue(null)
      const sendMessage = jest.fn().mockResolvedValue({ externalMessageId: 'email-1', status: 'sent' })
      const container = buildContainer({ fork: { findOne }, sendMessage, credentials: null })

      await expect(sendSystemEmail(container as never, {
        to: 'user@example.com',
        subject: 'Hello',
        from: 'from@example.com',
        text: 'Hello',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })).rejects.toThrow('SYSTEM_EMAIL_CHANNEL_NOT_CONFIGURED')

      // The pin narrows the search to one id; it must not widen the scope. A row belonging to a
      // sibling organization can never match, so a pin aimed at one organization cannot make every
      // other organization send through the credentials that organization owns.
      expect(findOne).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          id: 'pinned-channel',
          tenantId: 'tenant-1',
          $or: [{ organizationId: 'org-1' }, { organizationId: null }],
        }),
        undefined,
      )
      expect(sendMessage).not.toHaveBeenCalled()
    })

    it('sends through a pinned tenant-wide channel and never falls back to the environment', async () => {
      process.env.SYSTEM_EMAIL_CHANNEL_ID = 'pinned-channel'
      const findOne = jest.fn().mockResolvedValue({
        providerKey: 'test-email',
        channelType: 'email',
        organizationId: null,
        isActive: true,
        status: 'connected',
      })
      const sendMessage = jest.fn().mockResolvedValue({ externalMessageId: 'email-1', status: 'sent' })
      const container = buildContainer({
        fork: { findOne },
        sendMessage,
        credentials: { token: 'tenant-token', fromAddress: 'tenant@example.com' },
      })

      await sendSystemEmail(container as never, {
        to: 'user@example.com',
        subject: 'Hello',
        from: 'from@example.com',
        text: 'Hello',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })

      expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        credentials: { token: 'tenant-token', fromAddress: 'tenant@example.com' },
      }))
    })

    it('fails closed rather than borrowing environment credentials for a pinned channel', async () => {
      process.env.SYSTEM_EMAIL_CHANNEL_ID = 'pinned-channel'
      const findOne = jest.fn().mockResolvedValue({
        providerKey: 'test-email',
        channelType: 'email',
        organizationId: 'org-1',
        isActive: true,
        status: 'connected',
      })
      const sendMessage = jest.fn().mockResolvedValue({ externalMessageId: 'email-1', status: 'sent' })
      const container = buildContainer({ fork: { findOne }, sendMessage, credentials: null })

      await expect(sendSystemEmail(container as never, {
        to: 'user@example.com',
        subject: 'Hello',
        from: 'from@example.com',
        text: 'Hello',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })).rejects.toThrow('SYSTEM_EMAIL_CREDENTIALS_NOT_CONFIGURED')
      expect(sendMessage).not.toHaveBeenCalled()
    })

    it('refuses a pinned channel that is no longer connected', async () => {
      process.env.SYSTEM_EMAIL_CHANNEL_ID = 'pinned-channel'
      const findOne = jest.fn().mockResolvedValue({
        providerKey: 'test-email',
        channelType: 'email',
        organizationId: 'org-1',
        isActive: true,
        status: 'disconnected',
      })
      const sendMessage = jest.fn().mockResolvedValue({ externalMessageId: 'email-1', status: 'sent' })
      const container = buildContainer({ fork: { findOne }, sendMessage, credentials: { token: 'tenant-token' } })

      await expect(sendSystemEmail(container as never, {
        to: 'user@example.com',
        subject: 'Hello',
        from: 'from@example.com',
        text: 'Hello',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })).rejects.toThrow('SYSTEM_EMAIL_CHANNEL_UNAVAILABLE')
      expect(sendMessage).not.toHaveBeenCalled()
    })
  })

  describe('multiple recipients', () => {
    const payload = {
      to: 'a@example.com',
      recipients: ['a@example.com', 'b@example.com'],
      subject: 'Hello',
      from: 'from@example.com',
      text: 'Hello',
    }

    it('passes every recipient to the adapter and reports all accepted', async () => {
      const convertOutbound = jest.fn().mockResolvedValue({ content: { text: 'Hello', bodyFormat: 'text' }, metadata: {} })
      const sendMessage = jest.fn().mockResolvedValue({ externalMessageId: 'email-1', status: 'sent' })
      const container = buildContainer({ fork: {}, sendMessage, credentials: null, convertOutbound })

      await expect(sendSystemEmail(container as never, payload)).resolves.toEqual({
        accepted: ['a@example.com', 'b@example.com'],
        rejected: [],
        status: 'sent',
        providerKey: 'test-email',
        externalMessageId: 'email-1',
      })
      expect(convertOutbound).toHaveBeenCalledWith(expect.objectContaining({
        channelMetadata: expect.objectContaining({ to: ['a@example.com', 'b@example.com'] }),
      }))
    })

    it('returns the accepted and rejected split on a partial rejection', async () => {
      const sendMessage = jest.fn().mockResolvedValue({
        externalMessageId: 'email-1',
        status: 'failed',
        error: 'SMTP_SEND_PARTIALLY_REJECTED: relay rejected B@example.com',
        metadata: { accepted: ['a@example.com'], rejected: ['B@example.com'] },
      })
      const container = buildContainer({ fork: {}, sendMessage, credentials: null })

      await expect(sendSystemEmail(container as never, payload)).resolves.toEqual({
        accepted: ['a@example.com'],
        rejected: [{ address: 'b@example.com', error: 'SMTP_SEND_PARTIALLY_REJECTED: relay rejected B@example.com' }],
        status: 'sent',
        providerKey: 'test-email',
        externalMessageId: 'email-1',
      })
    })

    it('retains the retry deadline only for temporary SMTP refusals in a recipient split', async () => {
      const retryAt = new Date('2027-01-01T10:00:00Z')
      const sendMessage = jest.fn().mockResolvedValue({
        externalMessageId: 'email-1',
        status: 'failed',
        error: 'refused',
        retryAt,
        metadata: { rejected: ['b@example.com', 'c@example.com'], rejectedTransient: ['B@example.com'] },
      })
      const container = buildContainer({ fork: {}, sendMessage, credentials: null })
      await expect(sendSystemEmail(container as never, {
        ...payload, recipients: ['a@example.com', 'b@example.com', 'c@example.com'],
      })).resolves.toEqual({
        accepted: ['a@example.com'],
        rejected: [
          { address: 'b@example.com', error: 'refused', transient: true, retryAt },
          { address: 'c@example.com', error: 'refused' },
        ],
        retryAt,
        status: 'sent',
        providerKey: 'test-email',
        externalMessageId: 'email-1',
      })
    })

    it('exposes temporary SMTP refusals individually when nobody was accepted', async () => {
      const sendMessage = jest.fn().mockResolvedValue({
        externalMessageId: '',
        status: 'failed',
        transient: false,
        error: 'all refused',
        metadata: { accepted: [], rejected: payload.recipients, rejectedTransient: ['B@example.com'] },
      })
      const container = buildContainer({ fork: {}, sendMessage, credentials: null })
      await expect(sendSystemEmail(container as never, payload)).rejects.toMatchObject({
        transient: false,
        rejected: [
          { address: 'a@example.com', error: 'all refused' },
          { address: 'b@example.com', error: 'all refused', transient: true },
        ],
      })
    })

    it('still throws when the adapter accepted nobody', async () => {
      const sendMessage = jest.fn().mockResolvedValue({
        externalMessageId: '',
        status: 'failed',
        error: 'SMTP_SEND_FAILED: down',
      })
      const container = buildContainer({ fork: {}, sendMessage, credentials: null })

      await expect(sendSystemEmail(container as never, payload)).rejects.toThrow('SMTP_SEND_FAILED: down')
    })

    it('tells the caller whether a failed send can be retried', async () => {
      const retryAt = new Date('2026-11-20T10:00:00Z')
      const rateLimited = jest.fn().mockResolvedValue({
        externalMessageId: '',
        status: 'failed',
        error: 'Too many requests',
        retryAt,
      })
      await expect(sendSystemEmail(buildContainer({ fork: {}, sendMessage: rateLimited, credentials: null }) as never, payload))
        .rejects.toMatchObject({ transient: true, retryAt })

      const rejected = jest.fn().mockResolvedValue({ externalMessageId: '', status: 'failed', error: 'SMTP_SEND_FAILED: 550 5.1.1 unknown' })
      await expect(sendSystemEmail(buildContainer({ fork: {}, sendMessage: rejected, credentials: null }) as never, payload))
        .rejects.toMatchObject({ transient: false })

      const network = jest.fn().mockRejectedValue(new Error('connect ECONNRESET'))
      await expect(sendSystemEmail(buildContainer({ fork: {}, sendMessage: network, credentials: null }) as never, payload))
        .rejects.toMatchObject({ transient: true, message: 'connect ECONNRESET' })
    })
  })

  describe('queued delivery mode', () => {
    beforeEach(() => {
      enqueueSystemEmailDeliveryMock.mockClear()
    })

    it('renders the body and enqueues instead of sending when queued mode is on', async () => {
      process.env.OM_SYSTEM_EMAIL_DELIVERY = 'queued'
      const sendMessage = jest.fn()
      const container = buildContainer({ fork: {}, sendMessage, credentials: null })

      enqueueSystemEmailDeliveryMock.mockResolvedValueOnce('delivery-1')

      const result = await sendSystemEmail(container as never, {
        to: 'user@example.com',
        subject: 'Hello',
        from: 'from@example.com',
        react: React.createElement('div', null, 'Hello'),
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })

      expect(result).toEqual({
        accepted: ['user@example.com'],
        rejected: [],
        status: 'queued',
        deliveryId: 'delivery-1',
      })
      expect(sendMessage).not.toHaveBeenCalled()
      expect(enqueueSystemEmailDeliveryMock).toHaveBeenCalledWith(
        container,
        expect.objectContaining({ to: 'user@example.com', tenantId: 'tenant-1' }),
        expect.objectContaining({ bodyFormat: 'html', html: expect.stringContaining('<div>Hello</div>') }),
      )
    })

    it('keeps header-bearing sends synchronous so custom headers reach the adapter', async () => {
      process.env.OM_SYSTEM_EMAIL_DELIVERY = 'queued'
      const sendMessage = jest.fn().mockResolvedValue({ status: 'sent' })
      const convertOutbound = jest.fn().mockResolvedValue({ content: { text: 'Hello' } })
      const container = buildContainer({ fork: { findOne: jest.fn().mockResolvedValue(null) }, sendMessage, convertOutbound, credentials: null })
      const headers = { 'X-Email-Reference': 'test-1' }
      await sendSystemEmail(container as never, {
        to: 'user@example.com', tenantId: 'tenant-1', subject: 'Hello', text: 'Hello',
        from: 'from@example.com', headers,
      })
      expect(enqueueSystemEmailDeliveryMock).not.toHaveBeenCalled()
      expect(convertOutbound).toHaveBeenCalledWith(expect.objectContaining({
        channelMetadata: expect.objectContaining({ headers }),
      }))
    })

    it('keeps a per-call sync override synchronous', async () => {
      process.env.OM_SYSTEM_EMAIL_DELIVERY = 'queued'
      const sendMessage = jest.fn().mockResolvedValue({ externalMessageId: 'email-1', status: 'sent' })
      const container = buildContainer({ fork: { findOne: jest.fn().mockResolvedValue(null) }, sendMessage, credentials: null })

      await sendSystemEmail(container as never, {
        to: 'user@example.com',
        subject: 'Hello',
        from: 'from@example.com',
        text: 'Hello',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        delivery: 'sync',
      })

      expect(enqueueSystemEmailDeliveryMock).not.toHaveBeenCalled()
      expect(sendMessage).toHaveBeenCalledTimes(1)
    })

    it('reports a queued send as accepted for its recipient', async () => {
      process.env.OM_SYSTEM_EMAIL_DELIVERY = 'queued'
      const container = buildContainer({ fork: {}, sendMessage: jest.fn(), credentials: null })
      enqueueSystemEmailDeliveryMock.mockResolvedValueOnce('delivery-2')

      await expect(sendSystemEmail(container as never, {
        to: 'user@example.com',
        subject: 'Hello',
        from: 'from@example.com',
        text: 'Hello',
        tenantId: 'tenant-1',
      })).resolves.toEqual({
        accepted: ['user@example.com'],
        rejected: [],
        status: 'queued',
        deliveryId: 'delivery-2',
      })
    })

    it('delivers a joint multi-recipient send synchronously even in queued mode', async () => {
      process.env.OM_SYSTEM_EMAIL_DELIVERY = 'queued'
      const sendMessage = jest.fn().mockResolvedValue({ externalMessageId: 'email-1', status: 'sent' })
      const container = buildContainer({ fork: { findOne: jest.fn().mockResolvedValue(null) }, sendMessage, credentials: null })

      await expect(sendSystemEmail(container as never, {
        to: 'a@example.com',
        recipients: ['a@example.com', 'b@example.com'],
        subject: 'Hello',
        from: 'from@example.com',
        text: 'Hello',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })).resolves.toEqual({
        accepted: ['a@example.com', 'b@example.com'],
        rejected: [],
        status: 'sent',
        providerKey: 'test-email',
        externalMessageId: 'email-1',
      })
      expect(enqueueSystemEmailDeliveryMock).not.toHaveBeenCalled()
      expect(sendMessage).toHaveBeenCalledTimes(1)
    })
  })

  it('reports unknown and disabled providers as unconfigured', () => {
    process.env.SYSTEM_EMAIL_PROVIDER = 'unknown-email-provider'
    expect(isSystemEmailTransportConfigured()).toBe(false)

    registerSystemEmailProviderConfigResolver({
      providerKey: 'disabled-email-provider',
      isConfigured: () => false,
      resolveCredentials: () => ({}),
    })
    process.env.SYSTEM_EMAIL_PROVIDER = 'disabled-email-provider'
    expect(isSystemEmailTransportConfigured()).toBe(false)
  })
})

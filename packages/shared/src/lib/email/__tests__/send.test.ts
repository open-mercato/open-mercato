import React from 'react'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { isEmailDeliveryConfigured } from '../config'
import { EmailSendError, readEmailDeliveryErrorHints, sendEmail, sendEmailWithResult, type ResolvedEmailPayload } from '../send'
import {
  clearRegisteredEmailTransportForTests,
  registerEmailTransport,
  type EmailTransport,
} from '../transport'

describe('sendEmail', () => {
  const originalEnv = process.env
  let sendMock: jest.Mock
  let tempDir: string | null = null

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      EMAIL_FROM: 'from@example.com',
    }
    sendMock = jest.fn().mockResolvedValue(undefined)
    clearRegisteredEmailTransportForTests()
  })

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true })
      tempDir = null
    }
    process.env = originalEnv
    clearRegisteredEmailTransportForTests()
  })

  it('delegates normalized payloads to the registered transport', async () => {
    registerEmailTransport({ id: 'test', send: sendMock })

    await sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      react: React.createElement('div', null, 'Hi'),
      replyTo: 'reply@example.com',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      attachments: [
        {
          filename: 'invoice.pdf',
          content: 'dGVzdA==',
          contentType: 'application/pdf',
        },
      ],
    })

    expect(sendMock).toHaveBeenCalledWith({
      to: 'user@example.com',
      subject: 'Hello',
      from: 'from@example.com',
      fromIsInstanceDefault: true,
      react: expect.any(Object),
      html: undefined,
      text: undefined,
      replyTo: 'reply@example.com',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      attachments: [
        {
          filename: 'invoice.pdf',
          content: 'dGVzdA==',
          contentType: 'application/pdf',
        },
      ],
    })
  })

  it('delegates html and text bodies without provider-specific rendering', async () => {
    registerEmailTransport({ id: 'test', send: sendMock })

    await sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      html: '<p>Hello</p>',
      text: 'Hello',
    })

    expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({
      html: '<p>Hello</p>',
      text: 'Hello',
    }))
  })

  it('passes extra MIME headers through to the transport untouched', async () => {
    registerEmailTransport({ id: 'test', send: sendMock })

    await sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      react: React.createElement('div', null, 'Hi'),
      headers: {
        'List-Unsubscribe': '<https://example.com/unsubscribe>',
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    })

    expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({
      headers: {
        'List-Unsubscribe': '<https://example.com/unsubscribe>',
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    }))
  })

  it('omits headers from the resolved payload when the caller did not pass any', async () => {
    registerEmailTransport({ id: 'test', send: sendMock })

    await sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      react: React.createElement('div', null, 'Hi'),
    })

    expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({ headers: undefined }))
  })

  it('marks an inherited sender so transports can prefer a tenant-configured one', async () => {
    registerEmailTransport({ id: 'test', send: sendMock })

    await sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      react: React.createElement('div', null, 'Hi'),
    })

    expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({
      fromIsInstanceDefault: true,
    }))
  })

  it('does not mark a sender the caller passed explicitly', async () => {
    registerEmailTransport({ id: 'test', send: sendMock })

    await sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      from: 'chosen@example.com',
      react: React.createElement('div', null, 'Hi'),
    })

    expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({
      from: 'chosen@example.com',
      fromIsInstanceDefault: false,
    }))
  })

  it('falls back to NOTIFICATIONS_EMAIL_FROM when EMAIL_FROM is not set', async () => {
    delete process.env.EMAIL_FROM
    process.env.NOTIFICATIONS_EMAIL_FROM = 'notifications@example.com'
    registerEmailTransport({ id: 'test', send: sendMock })

    await sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      react: React.createElement('div', null, 'Hi'),
    })

    expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({
      from: 'notifications@example.com',
    }))
  })

  it('falls back to ADMIN_EMAIL when sender-specific env vars are not set', async () => {
    delete process.env.EMAIL_FROM
    delete process.env.NOTIFICATIONS_EMAIL_FROM
    process.env.ADMIN_EMAIL = 'admin@example.com'
    registerEmailTransport({ id: 'test', send: sendMock })

    await sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      react: React.createElement('div', null, 'Hi'),
    })

    expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({
      from: 'admin@example.com',
    }))
  })

  it('throws a clear error when no sender address is configured', async () => {
    delete process.env.EMAIL_FROM
    delete process.env.NOTIFICATIONS_EMAIL_FROM
    delete process.env.ADMIN_EMAIL
    registerEmailTransport({ id: 'test', send: sendMock })

    await expect(sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      react: React.createElement('div', null, 'Hi'),
    })).rejects.toThrow('EMAIL_FROM_NOT_CONFIGURED')
  })

  it('throws a clear error when no transport is registered', async () => {
    await expect(sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      react: React.createElement('div', null, 'Hi'),
    })).rejects.toThrow('EMAIL_TRANSPORT_NOT_CONFIGURED')
  })

  it('skips transport delivery when email delivery is disabled', async () => {
    process.env.OM_DISABLE_EMAIL_DELIVERY = 'yes'
    registerEmailTransport({ id: 'test', send: sendMock })

    const result = await sendEmailWithResult({
      to: 'user@example.com',
      subject: 'Hello',
      react: React.createElement('div', null, 'Hi'),
    })

    expect(sendMock).not.toHaveBeenCalled()
    expect(result).toEqual({ accepted: ['user@example.com'], rejected: [], status: 'skipped' })
  })

  it('reports a plain sent result for a transport that returns nothing', async () => {
    registerEmailTransport({ id: 'test', send: sendMock })

    const result = await sendEmailWithResult({ to: 'user@example.com', subject: 'Hello', text: 'Hi' })

    expect(result).toEqual({ accepted: ['user@example.com'], rejected: [], status: 'sent' })
  })

  it('returns the provider message id a transport reports via sendWithResult', async () => {
    const withResult = jest.fn().mockResolvedValue({
      accepted: ['user@example.com'],
      rejected: [],
      status: 'sent',
      providerKey: 'resend',
      externalMessageId: 'em_123',
    })
    registerEmailTransport({ id: 'test', send: sendMock, sendWithResult: withResult })

    const result = await sendEmailWithResult({ to: 'user@example.com', subject: 'Hello', text: 'Hi' })

    expect(result).toEqual({
      accepted: ['user@example.com'],
      rejected: [],
      status: 'sent',
      providerKey: 'resend',
      externalMessageId: 'em_123',
    })
  })

  it('keeps sendEmail resolving to nothing whatever the transport reports', async () => {
    const withResult = jest.fn().mockResolvedValue({
      accepted: ['user@example.com'],
      rejected: [],
      status: 'sent',
      providerKey: 'resend',
      externalMessageId: 'em_123',
    })
    registerEmailTransport({ id: 'test', send: sendMock, sendWithResult: withResult })

    await expect(sendEmail({ to: 'user@example.com', subject: 'Hello', text: 'Hi' })).resolves.toBeUndefined()
    expect(withResult).toHaveBeenCalledTimes(1)
  })

  it('returns the queued delivery id a transport reports when delivery is queued', async () => {
    const withResult = jest.fn().mockResolvedValue({
      accepted: ['user@example.com'],
      rejected: [],
      status: 'queued',
      deliveryId: 'delivery-1',
    })
    registerEmailTransport({ id: 'test', send: sendMock, sendWithResult: withResult })

    const result = await sendEmailWithResult({
      to: 'user@example.com',
      subject: 'Hello',
      text: 'Hi',
      delivery: 'queued',
    })

    expect(result).toEqual({
      accepted: ['user@example.com'],
      rejected: [],
      status: 'queued',
      deliveryId: 'delivery-1',
    })
  })

  it('collects per-recipient delivery ids when sending separately', async () => {
    const withResult = jest.fn()
      .mockResolvedValueOnce({
        accepted: ['a@example.com'],
        rejected: [],
        status: 'sent',
        providerKey: 'resend',
        externalMessageId: 'em_1',
      })
      .mockResolvedValueOnce({
        accepted: ['b@example.com'],
        rejected: [],
        status: 'sent',
        providerKey: 'resend',
        externalMessageId: 'em_2',
      })
    registerEmailTransport({ id: 'test', send: sendMock, sendWithResult: withResult })

    const result = await sendEmailWithResult({
      to: ['a@example.com', 'b@example.com'],
      sendSeparately: true,
      subject: 'Hello',
      text: 'Hi',
    })

    expect(result).toEqual({
      accepted: ['a@example.com', 'b@example.com'],
      rejected: [],
      status: 'sent',
      providerKey: 'resend',
      deliveries: [
        { recipients: ['a@example.com'], status: 'sent', providerKey: 'resend', externalMessageId: 'em_1' },
        { recipients: ['b@example.com'], status: 'sent', providerKey: 'resend', externalMessageId: 'em_2' },
      ],
    })
  })

  it('keeps the established boolean tokens for test-mode delivery suppression', async () => {
    process.env.OM_TEST_MODE = 'on'
    registerEmailTransport({ id: 'test', send: sendMock })

    await sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      react: React.createElement('div', null, 'Hi'),
    })

    expect(sendMock).not.toHaveBeenCalled()
  })

  it('does not let OM_DISABLE_EMAIL_DELIVERY=0 override test-mode delivery suppression', async () => {
    process.env.OM_TEST_MODE = '1'
    process.env.OM_DISABLE_EMAIL_DELIVERY = '0'
    registerEmailTransport({ id: 'test', send: sendMock })

    await sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      react: React.createElement('div', null, 'Hi'),
    })

    expect(sendMock).not.toHaveBeenCalled()
  })

  it('allows test-mode delivery only for the explicitly enabled capture adapter', async () => {
    process.env.OM_TEST_MODE = '1'
    process.env.OM_DISABLE_EMAIL_DELIVERY = '0'
    process.env.OM_ENABLE_TEST_CHANNEL_SEEDING = 'true'
    process.env.OM_ENABLE_TEST_EMAIL_CAPTURE_DELIVERY = 'true'
    process.env.SYSTEM_EMAIL_PROVIDER = '__test_seed__'
    registerEmailTransport({ id: 'test', send: sendMock })

    await sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      react: React.createElement('div', null, 'Hi'),
    })

    expect(sendMock).toHaveBeenCalledTimes(1)
  })

  it('captures email links in OM_TEST_MODE without external delivery', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'om-email-capture-'))
    const capturePath = join(tempDir, 'emails.jsonl')
    process.env.OM_TEST_MODE = '1'
    process.env.OM_TEST_EMAIL_CAPTURE_PATH = capturePath
    registerEmailTransport({ id: 'test', send: sendMock })

    await sendEmail({
      to: 'user@example.com',
      subject: 'Invite',
      react: React.createElement('div', null, [
        React.createElement('p', { key: 'text' }, 'Accept your invite'),
        React.createElement('a', { key: 'link', href: 'https://example.com/portal/invite?token=raw' }, 'Accept'),
      ]),
    })

    const rows = (await readFile(capturePath, 'utf8')).trim().split('\n')
    expect(rows).toHaveLength(1)
    expect(JSON.parse(rows[0])).toEqual(expect.objectContaining({
      to: 'user@example.com',
      subject: 'Invite',
      links: ['https://example.com/portal/invite?token=raw'],
      text: 'Accept your invite Accept',
    }))
    expect(sendMock).not.toHaveBeenCalled()
  })

  it('keeps sendEmail resolving void for existing callers', async () => {
    registerEmailTransport({ id: 'test', send: sendMock })

    await expect(sendEmail({ to: 'user@example.com', subject: 'Hello', text: 'Hi' })).resolves.toBeUndefined()
    expect(sendMock).toHaveBeenCalledTimes(1)
  })

  it('leaves the delivery mode to the transport for sendEmail but asks sendEmailWithResult for a synchronous send', async () => {
    registerEmailTransport({ id: 'test', send: sendMock })

    await sendEmail({ to: 'user@example.com', subject: 'Hello', text: 'Hi' })
    await sendEmail({ to: 'user@example.com', subject: 'Hello', text: 'Hi', delivery: 'queued' })
    await sendEmailWithResult({ to: 'user@example.com', subject: 'Hello', text: 'Hi' })
    await sendEmailWithResult({ to: 'user@example.com', subject: 'Hello', text: 'Hi', delivery: 'queued' })

    expect(sendMock.mock.calls.map(([payload]) => payload.delivery)).toEqual([undefined, 'queued', 'sync', 'queued'])
  })

  it('returns every address as accepted when the transport resolves void', async () => {
    registerEmailTransport({ id: 'test', send: sendMock })

    await expect(sendEmailWithResult({ to: 'user@example.com', subject: 'Hello', text: 'Hi' })).resolves.toEqual({
      accepted: ['user@example.com'],
      rejected: [],
      status: 'sent',
    })
    expect(sendMock.mock.calls[0][0]).not.toHaveProperty('recipients')
  })

  it('passes all recipients in one call to a transport that supports multiple recipients', async () => {
    registerEmailTransport({ id: 'test', send: sendMock, supportsMultipleRecipients: true })

    const result = await sendEmailWithResult({ to: ['a@example.com', 'b@example.com'], subject: 'Hello', text: 'Hi' })

    expect(sendMock).toHaveBeenCalledTimes(1)
    expect(sendMock.mock.calls[0][0]).toEqual(expect.objectContaining({
      to: 'a@example.com',
      recipients: ['a@example.com', 'b@example.com'],
    }))
    expect(result.accepted).toEqual(['a@example.com', 'b@example.com'])
  })

  it('refuses a joint multi-recipient send through a transport without the flag', async () => {
    registerEmailTransport({ id: 'test', send: sendMock })

    await expect(sendEmailWithResult({ to: ['a@example.com', 'b@example.com'], subject: 'Hello', text: 'Hi' }))
      .rejects.toThrow('EMAIL_TRANSPORT_MULTI_RECIPIENT_UNSUPPORTED')
    expect(sendMock).not.toHaveBeenCalled()
  })

  it('keeps a void-returning send() assignable to EmailTransport', async () => {
    const legacySend = async (_payload: ResolvedEmailPayload): Promise<void> => {}
    const legacy: EmailTransport = { id: 'legacy', send: legacySend }
    const delegateToVoid: (payload: ResolvedEmailPayload) => Promise<void> = legacy.send
    registerEmailTransport({ ...legacy, send: delegateToVoid })

    await expect(sendEmailWithResult({ to: 'user@example.com', subject: 'Hello', text: 'Hi' }))
      .resolves.toEqual({ accepted: ['user@example.com'], rejected: [], status: 'sent' })
  })

  it('falls back to send() with every address accepted per separate call when sendWithResult is absent', async () => {
    registerEmailTransport({ id: 'test', send: sendMock })

    await expect(sendEmailWithResult({ to: ['a@example.com', 'b@example.com'], sendSeparately: true, subject: 'Hello', text: 'Hi' }))
      .resolves.toEqual({
        accepted: ['a@example.com', 'b@example.com'],
        rejected: [],
        status: 'sent',
        deliveries: [
          { recipients: ['a@example.com'], status: 'sent' },
          { recipients: ['b@example.com'], status: 'sent' },
        ],
      })
    expect(sendMock).toHaveBeenCalledTimes(2)
  })

  it('prefers sendWithResult over send when the transport provides both', async () => {
    const withResult = jest.fn().mockResolvedValue({ accepted: [], rejected: [{ address: 'user@example.com', error: 'rejected' }] })
    registerEmailTransport({ id: 'test', send: sendMock, sendWithResult: withResult })

    await expect(sendEmailWithResult({ to: 'user@example.com', subject: 'Hello', text: 'Hi' }))
      .rejects.toThrow('EMAIL_SEND_REJECTED: user@example.com: rejected')
    expect(sendMock).not.toHaveBeenCalled()
  })

  it('fans out one transport call per address when sending separately and merges results', async () => {
    sendMock
      .mockResolvedValueOnce({ accepted: ['a@example.com'], rejected: [] })
      .mockResolvedValueOnce({ accepted: [], rejected: [{ address: 'b@example.com', error: 'mailbox unavailable' }] })
      .mockRejectedValueOnce(new Error('connection reset'))
    registerEmailTransport({ id: 'test', send: jest.fn(), sendWithResult: sendMock })

    const result = await sendEmailWithResult({
      to: ['a@example.com', 'b@example.com', 'c@example.com'],
      sendSeparately: true,
      subject: 'Hello',
      text: 'Hi',
    })

    expect(sendMock).toHaveBeenCalledTimes(3)
    expect(sendMock.mock.calls.map((call) => call[0].to)).toEqual(['a@example.com', 'b@example.com', 'c@example.com'])
    expect(sendMock.mock.calls.every((call) => call[0].recipients === undefined)).toBe(true)
    expect(result).toEqual({
      accepted: ['a@example.com'],
      rejected: [
        { address: 'b@example.com', error: 'mailbox unavailable' },
        { address: 'c@example.com', error: 'connection reset' },
      ],
      status: 'sent',
      deliveries: [{ recipients: ['a@example.com'], status: 'sent' }],
    })
  })

  it('keeps the latest retryAt reported by the transport', async () => {
    const early = new Date('2026-11-19T10:00:00Z')
    const late = new Date('2026-11-19T11:00:00Z')
    sendMock
      .mockResolvedValueOnce({ accepted: ['a@example.com'], rejected: [], retryAt: early })
      .mockResolvedValueOnce({ accepted: ['b@example.com'], rejected: [], retryAt: late })
    registerEmailTransport({ id: 'test', send: jest.fn(), sendWithResult: sendMock })

    const result = await sendEmailWithResult({ to: ['a@example.com', 'b@example.com'], sendSeparately: true, subject: 'Hello', text: 'Hi' })

    expect(result.retryAt).toEqual(late)
  })

  it('returns partial rejection normally but throws when no address was accepted', async () => {
    sendMock.mockResolvedValueOnce({
      accepted: ['a@example.com'],
      rejected: [{ address: 'b@example.com', error: 'rejected' }],
    })
    registerEmailTransport({ id: 'test', send: jest.fn(), sendWithResult: sendMock, supportsMultipleRecipients: true })
    await expect(sendEmailWithResult({ to: ['a@example.com', 'b@example.com'], subject: 'Hello', text: 'Hi' }))
      .resolves.toEqual({
        accepted: ['a@example.com'],
        rejected: [{ address: 'b@example.com', error: 'rejected' }],
        status: 'sent',
      })

    sendMock.mockResolvedValueOnce({ accepted: [], rejected: [{ address: 'user@example.com', error: 'rejected' }] })
    await expect(sendEmailWithResult({ to: 'user@example.com', subject: 'Hello', text: 'Hi' }))
      .rejects.toThrow('EMAIL_SEND_REJECTED: user@example.com: rejected')
  })

  it('propagates a transport error on a joint send', async () => {
    sendMock.mockRejectedValueOnce(new Error('SMTP_SEND_FAILED: down'))
    registerEmailTransport({ id: 'test', send: sendMock })

    await expect(sendEmailWithResult({ to: 'user@example.com', subject: 'Hello', text: 'Hi' })).rejects.toThrow('SMTP_SEND_FAILED: down')
  })

  it('keeps transient hints per address on a separate send and on the all-rejected error', async () => {
    const retryAt = new Date('2026-11-19T12:00:00Z')
    sendMock
      .mockRejectedValueOnce(new EmailSendError('rate limited', { transient: true, retryAt }))
      .mockRejectedValueOnce(new EmailSendError('rate limited', { transient: true }))
    registerEmailTransport({ id: 'test', send: sendMock })

    const failure = await sendEmailWithResult({ to: ['a@example.com', 'b@example.com'], sendSeparately: true, subject: 'Hello', text: 'Hi' })
      .catch((error: unknown) => error)

    expect(readEmailDeliveryErrorHints(failure)).toEqual({
      transient: true,
      retryAt,
      rejected: [
        { address: 'a@example.com', error: 'rate limited', transient: true, retryAt },
        { address: 'b@example.com', error: 'rate limited', transient: true },
      ],
    })
  })

  it('reports an all-rejected send as permanent when any address failed permanently', async () => {
    sendMock
      .mockRejectedValueOnce(new EmailSendError('rate limited', { transient: true }))
      .mockRejectedValueOnce(new Error('mailbox unavailable'))
    registerEmailTransport({ id: 'test', send: sendMock })

    const failure = await sendEmailWithResult({ to: ['a@example.com', 'b@example.com'], sendSeparately: true, subject: 'Hello', text: 'Hi' })
      .catch((error: unknown) => error)

    expect(readEmailDeliveryErrorHints(failure).transient).toBe(false)
    expect(readEmailDeliveryErrorHints('nope')).toEqual({})
  })

  it('captures every address in OM_TEST_MODE for joint and separate sends', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'om-email-capture-'))
    const capturePath = join(tempDir, 'emails.jsonl')
    process.env.OM_TEST_MODE = '1'
    process.env.OM_TEST_EMAIL_CAPTURE_PATH = capturePath
    registerEmailTransport({ id: 'test', send: sendMock })

    await expect(sendEmailWithResult({ to: ['a@example.com', 'b@example.com'], subject: 'Joint', text: 'Hi' }))
      .resolves.toEqual({ accepted: ['a@example.com', 'b@example.com'], rejected: [], status: 'skipped' })
    await sendEmail({ to: ['c@example.com', 'd@example.com'], sendSeparately: true, subject: 'Separate', text: 'Hi' })

    const rows = (await readFile(capturePath, 'utf8')).trim().split('\n').map((row) => JSON.parse(row))
    expect(rows.map((row) => [row.subject, row.to, row.recipients])).toEqual([
      ['Joint', 'a@example.com', ['a@example.com', 'b@example.com']],
      ['Separate', 'c@example.com', ['c@example.com']],
      ['Separate', 'd@example.com', ['d@example.com']],
    ])
    expect(sendMock).not.toHaveBeenCalled()
  })

  it('reports configured only when a sender and configured transport are present', () => {
    expect(isEmailDeliveryConfigured()).toBe(false)

    registerEmailTransport({ id: 'test', send: sendMock, isConfigured: () => false })
    expect(isEmailDeliveryConfigured()).toBe(false)

    registerEmailTransport({ id: 'test', send: sendMock, isConfigured: () => true })
    expect(isEmailDeliveryConfigured()).toBe(true)
  })
})

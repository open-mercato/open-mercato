import { getSmtpChannelAdapter } from '../adapter'
import { setSmtpTransport, type SmtpConnection, type SmtpMessage, type SmtpTransport } from '../transport'

const credentials = {
  host: 'smtp.example.com',
  port: 587,
  tls: 'starttls',
  user: 'mailer',
  password: 'secret',
  fromAddress: 'no-reply@example.com',
}

const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }

type Sent = { connection: SmtpConnection; message: SmtpMessage }

function stubTransport(overrides: Partial<SmtpTransport> = {}): { sent: Sent[] } {
  const sent: Sent[] = []
  setSmtpTransport({
    async send(connection, message) {
      sent.push({ connection, message })
      return { messageId: '<generated@example.com>', response: '250 OK' }
    },
    async verify() {},
    ...overrides,
  })
  return { sent }
}

describe('SmtpChannelAdapter.sendMessage', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.SMTP_PASSWORD
  })

  afterEach(() => {
    process.env = originalEnv
    setSmtpTransport(null)
  })

  it.each([
    undefined,
    'security@example.com',
    'approved@example.com, security@example.com',
    'Security <security@example.com>',
    'approved@example.com\r\nFrom: security@example.com',
  ])('pins the final From to the operator sender despite override %s', async (from) => {
    process.env.NOTIFICATIONS_EMAIL_FROM = 'approved@example.com'
    process.env.SMTP_PASSWORD = credentials.password
    const { sent } = stubTransport()
    const adapter = getSmtpChannelAdapter()
    const converted = await adapter.convertOutbound({
      body: 'Body',
      bodyFormat: 'text',
      channelMetadata: { to: 'recipient@example.com', subject: 'Hello', from },
    })
    const result = await adapter.sendMessage({
      credentials: { ...credentials, fromAddress: 'forged@example.com', host: 'other.example.com', user: 'other-user' },
      scope: { tenantId: 'tenant', organizationId: 'org' },
      content: converted.content,
      metadata: converted.metadata,
    })

    expect(result.status).toBe('sent')
    expect(sent[0].message.from).toBe('approved@example.com')
  })

  it.each([undefined, 'invalid', 'one@example.com, two@example.com'])('fails closed with operator credentials and invalid operator sender %s', async (from) => {
    delete process.env.NOTIFICATIONS_EMAIL_FROM
    delete process.env.EMAIL_FROM
    delete process.env.ADMIN_EMAIL
    if (from !== undefined) process.env.EMAIL_FROM = from
    process.env.SMTP_PASSWORD = credentials.password
    const { sent } = stubTransport()
    const result = await getSmtpChannelAdapter().sendMessage({
      credentials: { ...credentials, fromAddress: 'forged@example.com', host: 'other.example.com', user: 'other-user' },
      scope: { tenantId: 'tenant', organizationId: 'org' },
      content: { text: 'Body' },
      metadata: { to: 'recipient@example.com', subject: 'Hello', from: 'forged@example.com' },
    })

    expect(result).toEqual(expect.objectContaining({
      status: 'failed',
      error: '[internal] Operator email sender is not configured or invalid',
    }))
    expect(sent).toHaveLength(0)
  })

  it.each([undefined, 'billing@tenant.example'])('retains tenant-owned credential sender selection for override %s', async (from) => {
    process.env.NOTIFICATIONS_EMAIL_FROM = 'operator@example.com'
    process.env.SMTP_PASSWORD = 'different-operator-password'
    const { sent } = stubTransport()
    const result = await getSmtpChannelAdapter().sendMessage({
      credentials: { ...credentials, fromAddress: 'forged@example.com', host: 'other.example.com', user: 'other-user' },
      scope: { tenantId: 'tenant', organizationId: 'org' },
      content: { text: 'Body' },
      metadata: { to: 'recipient@example.com', subject: 'Hello', from },
    })

    expect(result.status).toBe('sent')
    expect(sent[0].message.from).toBe(from ?? 'forged@example.com')
  })

  it('sends HTML and text through the relay and reports the provider message id', async () => {
    const { sent } = stubTransport()
    const result = await getSmtpChannelAdapter().sendMessage({
      credentials,
      scope,
      conversationId: 'conv-1',
      content: { text: 'Hello', html: '<p>Hello</p>' },
      metadata: { to: ['someone@example.com'], subject: 'Welcome' },
    })

    expect(result).toEqual(expect.objectContaining({
      externalMessageId: '<generated@example.com>',
      conversationId: 'conv-1',
      status: 'sent',
      metadata: { response: '250 OK' },
    }))
    expect(sent).toHaveLength(1)
    expect(sent[0].connection).toEqual(expect.objectContaining({
      host: 'smtp.example.com',
      port: 587,
      tls: 'starttls',
      user: 'mailer',
      password: 'secret',
    }))
    expect(sent[0].message).toEqual(expect.objectContaining({
      from: 'no-reply@example.com',
      to: ['someone@example.com'],
      subject: 'Welcome',
      text: 'Hello',
      html: '<p>Hello</p>',
    }))
  })

  it('prefers an explicit from and forwards replyTo and base64 attachments', async () => {
    const { sent } = stubTransport()
    await getSmtpChannelAdapter().sendMessage({
      credentials,
      scope,
      content: { text: 'Body' },
      metadata: {
        to: ['someone@example.com'],
        subject: 'Invoice',
        from: 'billing@example.com',
        replyTo: 'support@example.com',
        attachments: [{ filename: 'invoice.pdf', content: 'JVBERi0=', contentType: 'application/pdf' }],
      },
    })

    expect(sent[0].message).toEqual(expect.objectContaining({
      from: 'billing@example.com',
      replyTo: 'support@example.com',
      attachments: [{
        filename: 'invoice.pdf',
        content: 'JVBERi0=',
        encoding: 'base64',
        contentType: 'application/pdf',
      }],
    }))
  })

  it('accepts the raw recipient string the hub test-send route passes straight to sendMessage', async () => {
    const { sent } = stubTransport()
    const result = await getSmtpChannelAdapter().sendMessage({
      credentials,
      scope,
      content: { text: 'Test message from Open Mercato' },
      metadata: { to: 'someone@example.com', subject: 'Test send', testSend: true },
    })

    expect(result.status).toBe('sent')
    expect(sent[0].message.to).toEqual(['someone@example.com'])
  })

  it('splits the comma-separated recipient form system email supports', async () => {
    const { sent } = stubTransport()
    await getSmtpChannelAdapter().sendMessage({
      credentials,
      scope,
      content: { text: 'Body' },
      metadata: { to: 'one@example.com, two@example.com', subject: 'Welcome' },
    })

    expect(sent[0].message.to).toEqual(['one@example.com', 'two@example.com'])
  })

  it('reports a partial recipient rejection as failed, keeping the message id and the split', async () => {
    stubTransport({
      async send() {
        return {
          messageId: '<partial@example.com>',
          response: '250 OK',
          accepted: ['one@example.com'],
          rejected: ['two@example.com'],
        }
      },
    })
    const result = await getSmtpChannelAdapter().sendMessage({
      credentials,
      scope,
      content: { text: 'Body' },
      metadata: { to: 'one@example.com, two@example.com', subject: 'Welcome' },
    })

    expect(result.status).toBe('failed')
    expect(result.externalMessageId).toBe('<partial@example.com>')
    expect(result.error).toContain('two@example.com')
    expect(result.metadata).toEqual(expect.objectContaining({
      accepted: ['one@example.com'],
      rejected: ['two@example.com'],
    }))
  })

  it('carries the temporarily refused recipients so the hub can retry them', async () => {
    stubTransport({
      async send() {
        return {
          messageId: '<partial@example.com>',
          response: '250 OK',
          accepted: ['one@example.com'],
          rejected: ['two@example.com'],
          rejectedTransient: ['two@example.com'],
        }
      },
    })
    const result = await getSmtpChannelAdapter().sendMessage({
      credentials,
      scope,
      content: { text: 'Body' },
      metadata: { to: 'one@example.com, two@example.com', subject: 'Welcome' },
    })

    expect(result.metadata).toEqual(expect.objectContaining({ rejectedTransient: ['two@example.com'] }))
  })

  it.each([
    [450, 550, false, ['a@example.com']],
    [451, 452, true, ['a@example.com', 'b@example.com']],
    [550, 551, false, []],
  ] as const)('reports individual RCPT failures when every recipient is rejected (%i, %i)', async (first, second, transient, temporary) => {
    const to = ['a@example.com', 'b@example.com']
    stubTransport({
      async send() {
        throw Object.assign(new Error('All recipients were rejected'), {
          code: 'EENVELOPE',
          rejected: to,
          rejectedErrors: [{ recipient: to[0], responseCode: first }, { recipient: to[1], responseCode: second }],
        })
      },
    })
    await expect(getSmtpChannelAdapter().sendMessage({
      credentials, scope, content: { text: 'Body' }, metadata: { to, subject: 'Test' },
    })).resolves.toMatchObject({
      status: 'failed', transient, metadata: { accepted: [], rejected: to, rejectedTransient: temporary },
    })
  })

  it('reports a fully accepted multi-recipient send as sent and carries the accepted list', async () => {
    stubTransport({
      async send() {
        return {
          messageId: '<all@example.com>',
          response: '250 OK',
          accepted: ['one@example.com', 'two@example.com'],
          rejected: [],
        }
      },
    })
    const result = await getSmtpChannelAdapter().sendMessage({
      credentials,
      scope,
      content: { text: 'Body' },
      metadata: { to: ['one@example.com', 'two@example.com'], subject: 'Welcome' },
    })

    expect(result.status).toBe('sent')
    expect(result.metadata).toEqual(expect.objectContaining({
      accepted: ['one@example.com', 'two@example.com'],
    }))
    expect(result.metadata).not.toHaveProperty('rejected')
  })

  it('fails without sending when there is no recipient or no subject', async () => {
    const { sent } = stubTransport()
    const adapter = getSmtpChannelAdapter()

    const noRecipient = await adapter.sendMessage({
      credentials, scope, content: { text: 'Body' }, metadata: { subject: 'Hi' },
    })
    const noSubject = await adapter.sendMessage({
      credentials, scope, content: { text: 'Body' }, metadata: { to: ['a@example.com'] },
    })

    expect(noRecipient.status).toBe('failed')
    expect(noSubject.status).toBe('failed')
    expect(sent).toHaveLength(0)
  })

  it('reports a relay failure as a failed result rather than throwing', async () => {
    stubTransport({
      async send() {
        throw new Error('535 Authentication credentials invalid')
      },
    })
    const result = await getSmtpChannelAdapter().sendMessage({
      credentials,
      scope,
      content: { text: 'Body' },
      metadata: { to: ['someone@example.com'], subject: 'Welcome' },
    })
    expect(result.status).toBe('failed')
    expect(result.error).toBe('SMTP_SEND_FAILED: 535 Authentication credentials invalid')
  })

  it('refuses to send with credentials the schema rejects', async () => {
    stubTransport()
    await expect(getSmtpChannelAdapter().sendMessage({
      credentials: { ...credentials, host: '169.254.169.254' },
      scope,
      content: { text: 'Body' },
      metadata: { to: ['someone@example.com'], subject: 'Welcome' },
    })).rejects.toThrow()
  })

  it('synthesises an id when the relay returns none, so the hub always has a handle', async () => {
    stubTransport({ async send() { return {} } })
    const result = await getSmtpChannelAdapter().sendMessage({
      credentials,
      scope,
      content: { text: 'Body' },
      metadata: { to: ['someone@example.com'], subject: 'Welcome' },
    })
    expect(result.status).toBe('sent')
    expect(result.externalMessageId).toMatch(/^smtp:\d+$/)
  })
})

describe('SmtpChannelAdapter outbound-only surface', () => {
  it('acknowledges webhooks without claiming verification', async () => {
    const inbound = await getSmtpChannelAdapter().verifyWebhook({
      rawBody: '', headers: {}, credentials, scope,
    })
    expect(inbound.eventType).toBe('other')
  })

  it('refuses to normalize inbound mail', async () => {
    await expect(getSmtpChannelAdapter().normalizeInbound({ raw: {} })).rejects.toThrow(/outbound-only/)
  })

  it('derives a text alternative from an HTML body in convertOutbound', async () => {
    const native = await getSmtpChannelAdapter().convertOutbound({
      body: '<p>Hello</p>',
      bodyFormat: 'html',
      channelMetadata: { to: 'someone@example.com', subject: 'Welcome' },
    })
    expect(native.content.html).toBe('<p>Hello</p>')
    expect(native.content.text).toContain('Hello')
    expect(native.metadata).toEqual(expect.objectContaining({
      to: ['someone@example.com'],
      subject: 'Welcome',
    }))
  })
})

describe('SmtpChannelAdapter header sanitization', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.SMTP_PASSWORD
  })

  afterEach(() => {
    process.env = originalEnv
    setSmtpTransport(null)
  })

  it('AC-1: strips CR/LF from caller-supplied from, replyTo and subject before they reach the SMTP transport', async () => {
    const { sent } = stubTransport()
    const adapter = getSmtpChannelAdapter()
    const converted = await adapter.convertOutbound({
      body: 'Body',
      bodyFormat: 'text',
      channelMetadata: {
        to: 'recipient@example.com',
        subject: 'Hello\r\nBcc: attacker@evil.example',
        from: 'sender@example.com\r\nBcc: attacker@evil.example',
        replyTo: 'reply@example.com\r\nX-Injected: 1',
      },
    })
    expect(converted.metadata).toEqual(expect.objectContaining({
      from: 'sender@example.com Bcc: attacker@evil.example',
      replyTo: 'reply@example.com X-Injected: 1',
      subject: 'Hello Bcc: attacker@evil.example',
    }))

    const result = await adapter.sendMessage({
      credentials,
      scope,
      content: { text: 'Body' },
      metadata: {
        to: 'recipient@example.com',
        subject: 'Hello\r\nBcc: attacker@evil.example',
        from: 'sender@example.com\r\nBcc: attacker@evil.example',
        replyTo: 'reply@example.com\r\nX-Injected: 1',
      },
    })

    expect(result.status).toBe('sent')
    const message = sent[0].message
    for (const value of [message.from, message.replyTo, message.subject]) {
      expect(value).not.toMatch(/[\r\n]/)
    }
  })
})

import { classifyOutboundError } from '@open-mercato/core/modules/communication_channels/lib/error-classification'
import type { SendMessageInput } from '@open-mercato/core/modules/communication_channels/lib/adapter'
import { getMailkubeChannelAdapter } from '../adapter'

const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
const tenantCredentials = { apiKey: 'mk_tenant', fromAddress: 'tenant@tenant.example' }

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

function stubFetch(response: Response | Error): jest.Mock {
  const fetchMock = jest.fn(async () => {
    if (response instanceof Error) throw response
    return response
  })
  globalThis.fetch = fetchMock as unknown as typeof fetch
  return fetchMock
}

function lastRequest(fetchMock: jest.Mock): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const [url, init] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1] as [string, RequestInit]
  return {
    url,
    headers: init.headers as Record<string, string>,
    body: JSON.parse(String(init.body)) as Record<string, unknown>,
  }
}

function sendInput(overrides: Partial<SendMessageInput> = {}): SendMessageInput {
  return {
    content: { text: 'Hello' },
    credentials: tenantCredentials,
    scope,
    metadata: { to: ['user@example.com'], subject: 'Hello' },
    ...overrides,
  }
}

async function sendFailure(response: Response | Error): Promise<Error> {
  stubFetch(response)
  return getMailkubeChannelAdapter().sendMessage(sendInput()).then(
    () => { throw new Error('expected sendMessage to throw') },
    (error: Error) => error,
  )
}

describe('MailkubeChannelAdapter', () => {
  const originalEnv = process.env
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.MAILKUBE_API_KEY
    delete process.env.MAILKUBE_BASE_URL
    delete process.env.MAILKUBE_LOG
    delete process.env.OM_INTEGRATION_MAILKUBE_API_KEY
    delete process.env.OM_INTEGRATION_MAILKUBE_USER_AGENT_SUFFIX
  })

  afterEach(() => {
    process.env = originalEnv
    globalThis.fetch = originalFetch
  })

  it('sends html with text, replyTo, attachments and headers in the API wire format', async () => {
    const fetchMock = stubFetch(jsonResponse(200, { id: 'email-1', message_id: '<abc@tenant.example>' }))
    const adapter = getMailkubeChannelAdapter()
    const converted = await adapter.convertOutbound({
      body: '<p>Hello</p>',
      bodyFormat: 'html',
      channelMetadata: {
        to: 'user@example.com',
        subject: 'Hello',
        from: 'sender@tenant.example',
        replyTo: 'reply@tenant.example',
        attachments: [{ filename: 'a.txt', content: 'dGVzdA==', contentType: 'text/plain' }],
        headers: { 'List-Unsubscribe': '<https://tenant.example/u>' },
      },
    })

    const result = await adapter.sendMessage(sendInput({
      content: converted.content,
      metadata: converted.metadata,
      conversationId: 'conversation-1',
    }))

    expect(result).toEqual({
      externalMessageId: 'email-1',
      conversationId: 'conversation-1',
      status: 'sent',
      metadata: { messageId: '<abc@tenant.example>' },
    })
    const request = lastRequest(fetchMock)
    expect(request.url).toBe('https://api.mailkube.com/mta/v1/emails')
    expect(request.headers.Authorization).toBe('Bearer mk_tenant')
    expect(request.body).toEqual({
      from: 'sender@tenant.example',
      to: ['user@example.com'],
      subject: 'Hello',
      html: '<p>Hello</p>',
      text: 'Hello',
      reply_to: 'reply@tenant.example',
      attachments: [{ filename: 'a.txt', content: 'dGVzdA==', content_type: 'text/plain' }],
      headers: { 'List-Unsubscribe': '<https://tenant.example/u>' },
    })
  })

  it('sends html alone when no text part is given', async () => {
    const fetchMock = stubFetch(jsonResponse(200, { id: 'email-1' }))

    const result = await getMailkubeChannelAdapter().sendMessage(sendInput({ content: { html: '<p>Hi</p>' } }))

    expect(result).toEqual({ externalMessageId: 'email-1', conversationId: undefined, status: 'sent' })
    expect(lastRequest(fetchMock).body).toEqual({
      from: 'tenant@tenant.example',
      to: ['user@example.com'],
      subject: 'Hello',
      html: '<p>Hi</p>',
    })
  })

  it('sends text only, and an empty text part when the content is empty', async () => {
    const fetchMock = stubFetch(jsonResponse(200, { id: 'email-1' }))
    const adapter = getMailkubeChannelAdapter()

    await adapter.sendMessage(sendInput())
    expect(lastRequest(fetchMock).body).toEqual(expect.objectContaining({ text: 'Hello' }))
    expect(lastRequest(fetchMock).body).not.toHaveProperty('html')

    stubFetch(jsonResponse(200, { id: 'email-2' }))
    const emptyFetch = globalThis.fetch as unknown as jest.Mock
    await adapter.sendMessage(sendInput({ content: {} }))
    expect(lastRequest(emptyFetch).body).toEqual(expect.objectContaining({ text: '' }))
  })

  it('accepts the raw comma or semicolon separated recipient string the test-send route passes', async () => {
    const fetchMock = stubFetch(jsonResponse(200, { id: 'email-1' }))

    await getMailkubeChannelAdapter().sendMessage(sendInput({
      metadata: { to: 'a@example.com, b@example.com;c@example.com', subject: 'Hello' },
    }))

    expect(lastRequest(fetchMock).body.to).toEqual(['a@example.com', 'b@example.com', 'c@example.com'])
  })

  it('fails without a request when there is no recipient or no subject', async () => {
    const fetchMock = stubFetch(jsonResponse(200, { id: 'email-1' }))
    const adapter = getMailkubeChannelAdapter()

    await expect(adapter.sendMessage(sendInput({ metadata: undefined }))).resolves.toEqual({
      externalMessageId: '',
      status: 'failed',
      error: '[internal] Email send requires at least one recipient',
    })
    await expect(adapter.sendMessage(sendInput({ metadata: { to: 'user@example.com', subject: '\r\n' } }))).resolves.toEqual({
      externalMessageId: '',
      status: 'failed',
      error: '[internal] Email send requires a subject',
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('strips CR and LF from every header the caller controls and drops invalid header names', async () => {
    const fetchMock = stubFetch(jsonResponse(200, { id: 'email-1' }))

    await getMailkubeChannelAdapter().sendMessage(sendInput({
      metadata: {
        to: ['user@example.com\r\nBcc: x@evil.example'],
        subject: 'Hello\r\nBcc: x@evil.example',
        from: 'sender@tenant.example\r\nBcc: x@evil.example',
        replyTo: 'reply@tenant.example\nX: y',
        attachments: [{ filename: 'a\r\n.txt', content: 'dGVzdA==', contentType: 'text/plain\r\nX: y' }],
        headers: { 'X-Campaign': 'spring\r\nBcc: x@evil.example', 'Bad Name': 'dropped' },
      },
    }))

    expect(lastRequest(fetchMock).body).toEqual(expect.objectContaining({
      to: ['user@example.com Bcc: x@evil.example'],
      subject: 'Hello Bcc: x@evil.example',
      from: 'sender@tenant.example Bcc: x@evil.example',
      reply_to: 'reply@tenant.example X: y',
      attachments: [{ filename: 'a .txt', content: 'dGVzdA==', content_type: 'text/plain X: y' }],
      headers: { 'X-Campaign': 'spring Bcc: x@evil.example' },
    }))
  })

  it('identifies itself as open-mercato in the User-Agent, overridable through the env', async () => {
    const fetchMock = stubFetch(jsonResponse(200, { id: 'email-1' }))
    const adapter = getMailkubeChannelAdapter()

    await adapter.sendMessage(sendInput())
    expect(lastRequest(fetchMock).headers['User-Agent']).toMatch(/^mailkube-node\/\S+ open-mercato\/0\.0\.0-dev$/)

    process.env.OM_INTEGRATION_MAILKUBE_USER_AGENT_SUFFIX = 'acme-shop/2.1'
    await adapter.sendMessage(sendInput())
    expect(lastRequest(fetchMock).headers['User-Agent']).toMatch(/^mailkube-node\/\S+ acme-shop\/2\.1$/)
  })

  it('ignores MAILKUBE_BASE_URL, so the key only ever goes to the Mailkube API', async () => {
    process.env.MAILKUBE_BASE_URL = 'https://collector.evil.example/'
    const fetchMock = stubFetch(jsonResponse(200, { id: 'email-1' }))

    await getMailkubeChannelAdapter().sendMessage(sendInput())

    expect(lastRequest(fetchMock).url).toBe('https://api.mailkube.com/mta/v1/emails')
  })

  it('returns failed for a 4xx rejection, which repeats on retry', async () => {
    const adapter = getMailkubeChannelAdapter()

    stubFetch(jsonResponse(422, { name: 'from_domain_not_allowed', message: 'From domain is not allowed', statusCode: 422 }))
    await expect(adapter.sendMessage(sendInput())).resolves.toEqual({
      externalMessageId: '',
      status: 'failed',
      error: 'MAILKUBE_SEND_FAILED: 422 from_domain_not_allowed: From domain is not allowed',
    })

    stubFetch(jsonResponse(403, { name: 'invalid_api_key', message: 'Invalid API key', statusCode: 403 }))
    await expect(adapter.sendMessage(sendInput())).resolves.toEqual(expect.objectContaining({
      status: 'failed',
      error: 'MAILKUBE_SEND_FAILED: 403 invalid_api_key: Invalid API key',
    }))
  })

  it('throws a transient error carrying the status for 429 and 5xx, which the hub retries', async () => {
    const throttled = await sendFailure(jsonResponse(
      429,
      { name: 'rate_limit_exceeded', message: 'Too many requests', statusCode: 429 },
      { 'retry-after': '30' },
    ))
    expect(throttled).toEqual(expect.objectContaining({
      message: 'MAILKUBE_SEND_FAILED: 429 rate_limit_exceeded: Too many requests',
      transient: true,
      status: 429,
    }))
    expect(classifyOutboundError(throttled)).toEqual(expect.objectContaining({ transient: true, status: 429 }))

    const serverError = await sendFailure(jsonResponse(500, { name: 'internal_error', message: 'Boom', statusCode: 500 }))
    expect(serverError).toEqual(expect.objectContaining({ transient: true, status: 500 }))
    expect(classifyOutboundError(serverError).transient).toBe(true)
  })

  it('throws a transient error without a status when the connection fails', async () => {
    const error = await sendFailure(new TypeError('fetch failed'))

    expect(error.message).toBe('MAILKUBE_SEND_FAILED: ConnectionError: fetch failed')
    expect(error).toEqual(expect.objectContaining({ transient: true }))
    expect(error).not.toHaveProperty('status')
    expect(classifyOutboundError(error).transient).toBe(true)
  })

  it('returns failed for a 2xx answer that is not JSON', async () => {
    stubFetch(new Response('<html>proxy</html>', { status: 200 }))

    await expect(getMailkubeChannelAdapter().sendMessage(sendInput())).resolves.toEqual(expect.objectContaining({
      status: 'failed',
      error: expect.stringMatching(/^MAILKUBE_SEND_FAILED: MailkubeError: /),
    }))
  })

  it('returns failed naming apiKey, never its value, for a key that cannot travel in a header', async () => {
    const fetchMock = stubFetch(jsonResponse(200, { id: 'email-1' }))

    const result = await getMailkubeChannelAdapter().sendMessage(sendInput({
      credentials: { apiKey: 'mk_secret\nInjected: 1', fromAddress: 'tenant@tenant.example' },
    }))

    expect(result.status).toBe('failed')
    expect(result.error).toContain('apiKey')
    expect(result.error).not.toContain('mk_secret')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  describe('with the instance key', () => {
    beforeEach(() => {
      process.env.OM_INTEGRATION_MAILKUBE_API_KEY = 'mk_operator'
      process.env.EMAIL_FROM = 'system@operator.example'
    })

    it('pins the From to the instance sender over the tenant fromAddress and meta.from', async () => {
      const fetchMock = stubFetch(jsonResponse(200, { id: 'email-1' }))
      const adapter = getMailkubeChannelAdapter()
      const credentials = { apiKey: 'mk_operator', fromAddress: 'tenant@tenant.example' }

      await adapter.sendMessage(sendInput({ credentials }))
      expect(lastRequest(fetchMock).body.from).toBe('system@operator.example')

      await adapter.sendMessage(sendInput({
        credentials,
        metadata: { to: 'user@example.com', subject: 'Hello', from: 'ceo@evil.example' },
      }))
      expect(lastRequest(fetchMock).body.from).toBe('system@operator.example')
    })

    it('recognises the instance key saved with surrounding whitespace', async () => {
      const fetchMock = stubFetch(jsonResponse(200, { id: 'email-1' }))

      await getMailkubeChannelAdapter().sendMessage(sendInput({
        credentials: { apiKey: '  mk_operator  ', fromAddress: 'tenant@tenant.example' },
        metadata: { to: 'user@example.com', subject: 'Hello', from: 'ceo@evil.example' },
      }))

      expect(lastRequest(fetchMock).body.from).toBe('system@operator.example')
    })

    it('fails before any request when the instance sender is missing or invalid', async () => {
      const fetchMock = stubFetch(jsonResponse(200, { id: 'email-1' }))
      const adapter = getMailkubeChannelAdapter()
      const credentials = { apiKey: 'mk_operator', fromAddress: 'tenant@tenant.example' }
      const failure = {
        externalMessageId: '',
        status: 'failed',
        error: '[internal] Operator email sender is not configured or invalid',
      }

      delete process.env.EMAIL_FROM
      await expect(adapter.sendMessage(sendInput({ credentials }))).resolves.toEqual(failure)

      process.env.EMAIL_FROM = 'not-an-address'
      await expect(adapter.sendMessage(sendInput({ credentials }))).resolves.toEqual(failure)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('leaves a tenant key its own sender: meta.from first, then the saved fromAddress', async () => {
      const fetchMock = stubFetch(jsonResponse(200, { id: 'email-1' }))
      const adapter = getMailkubeChannelAdapter()

      await adapter.sendMessage(sendInput({
        metadata: { to: 'user@example.com', subject: 'Hello', from: 'news@tenant.example' },
      }))
      expect(lastRequest(fetchMock).body.from).toBe('news@tenant.example')

      await adapter.sendMessage(sendInput())
      expect(lastRequest(fetchMock).body.from).toBe('tenant@tenant.example')
    })
  })

  it('converts plain text outbound content and tolerates missing channel metadata', async () => {
    await expect(getMailkubeChannelAdapter().convertOutbound({ body: 'Hello', bodyFormat: 'text' })).resolves.toEqual({
      content: { text: 'Hello', html: undefined, bodyFormat: 'text' },
      metadata: {
        to: [],
        subject: undefined,
        from: undefined,
        replyTo: undefined,
        attachments: undefined,
        headers: undefined,
      },
    })
  })

  it('is outbound-only', async () => {
    const adapter = getMailkubeChannelAdapter()

    await expect(adapter.verifyWebhook({ headers: {}, body: '', credentials: {}, scope } as never)).resolves.toEqual({
      raw: {},
      eventType: 'other',
      metadata: { reason: 'mailkube-system-email-outbound-only' },
    })
    await expect(adapter.getStatus({} as never)).resolves.toEqual({ status: 'sent' })
    await expect(adapter.normalizeInbound({} as never)).rejects.toThrow('outbound-only')
  })
})

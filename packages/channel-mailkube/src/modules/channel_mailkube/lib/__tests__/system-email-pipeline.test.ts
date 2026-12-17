import { asValue, createContainer } from 'awilix'
import { classifyOutboundError } from '@open-mercato/core/modules/communication_channels/lib/error-classification'
import { sendSystemEmail } from '@open-mercato/core/modules/communication_channels/lib/system-email'
import type { ResolvedEmailPayload } from '@open-mercato/shared/lib/email/send'
import { getMailkubeChannelAdapter } from '../adapter'
import { registerMailkubeSystemEmailConfigResolver } from '../system-email-config'

jest.mock('@open-mercato/core/modules/communication_channels/lib/system-email-queue', () => ({
  enqueueSystemEmailDelivery: jest.fn(),
}))

type ContainerOptions = {
  findOne?: jest.Mock
  tenantCredentials?: Record<string, unknown>
}

function buildContainer({ findOne = jest.fn().mockResolvedValue(null), tenantCredentials }: ContainerOptions = {}) {
  const adapter = getMailkubeChannelAdapter()
  const container = createContainer()
  container.register({
    em: asValue({ fork: () => ({ findOne }) }),
    channelAdapterRegistry: asValue({ get: (key: string) => (key === 'mailkube' ? adapter : undefined) }),
  })
  if (tenantCredentials) {
    container.register({
      integrationCredentialsService: asValue({ resolve: jest.fn().mockResolvedValue(tenantCredentials) }),
    })
  }
  return container
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function stubFetch(response: Response): jest.Mock {
  const fetchMock = jest.fn(async () => response)
  globalThis.fetch = fetchMock as unknown as typeof fetch
  return fetchMock
}

function sentRequest(fetchMock: jest.Mock): { authorization: string; body: Record<string, unknown> } {
  const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
  return {
    authorization: (init.headers as Record<string, string>).Authorization,
    body: JSON.parse(String(init.body)) as Record<string, unknown>,
  }
}

const instancePayload: ResolvedEmailPayload = {
  to: 'user@example.com',
  subject: 'Reset your password',
  from: 'system@operator.example',
  fromIsInstanceDefault: true,
  text: 'Hello',
}

describe('Mailkube through the system email pipeline', () => {
  const originalEnv = process.env
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      SYSTEM_EMAIL_PROVIDER: 'mailkube',
      OM_INTEGRATION_MAILKUBE_API_KEY: 'mk_operator',
      EMAIL_FROM: 'system@operator.example',
    }
    delete process.env.NOTIFICATIONS_EMAIL_FROM
    delete process.env.SYSTEM_EMAIL_CHANNEL_ID
    delete process.env.OM_SYSTEM_EMAIL_DELIVERY
    delete process.env.MAILKUBE_BASE_URL
    registerMailkubeSystemEmailConfigResolver()
  })

  afterEach(() => {
    process.env = originalEnv
    globalThis.fetch = originalFetch
  })

  it('sends an instance email once with the instance key and sender', async () => {
    const fetchMock = stubFetch(jsonResponse(200, { id: 'email-1' }))

    await sendSystemEmail(buildContainer() as never, instancePayload)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const request = sentRequest(fetchMock)
    expect(request.authorization).toBe('Bearer mk_operator')
    expect(request.body).toEqual(expect.objectContaining({
      from: 'system@operator.example',
      to: ['user@example.com'],
      subject: 'Reset your password',
      text: 'Hello',
    }))
  })

  it('replaces a caller-supplied From with the instance sender', async () => {
    const fetchMock = stubFetch(jsonResponse(200, { id: 'email-1' }))

    await sendSystemEmail(buildContainer() as never, {
      ...instancePayload,
      from: 'ceo@evil.example',
      fromIsInstanceDefault: false,
    })

    expect(sentRequest(fetchMock).body.from).toBe('system@operator.example')
  })

  it('surfaces a 500 as an error the delivery worker retries, and a 422 as one it does not', async () => {
    stubFetch(jsonResponse(500, { name: 'internal_error', message: 'Boom', statusCode: 500 }))
    const serverError = await sendSystemEmail(buildContainer() as never, instancePayload).catch((error: unknown) => error)
    expect(classifyOutboundError(serverError)).toEqual(expect.objectContaining({ transient: true, status: 500 }))

    stubFetch(jsonResponse(422, { name: 'from_domain_not_allowed', message: 'From domain is not allowed', statusCode: 422 }))
    const rejection = await sendSystemEmail(buildContainer() as never, instancePayload).catch((error: unknown) => error)
    expect(rejection).toEqual(expect.objectContaining({
      message: 'MAILKUBE_SEND_FAILED: 422 from_domain_not_allowed: From domain is not allowed',
    }))
    expect(classifyOutboundError(rejection).transient).toBe(false)
  })

  it('sends a tenant email with the tenant key and the tenant sender', async () => {
    const fetchMock = stubFetch(jsonResponse(200, { id: 'email-1' }))
    const findOne = jest.fn().mockResolvedValue({
      providerKey: 'mailkube',
      channelType: 'email',
      organizationId: 'org-1',
      isActive: true,
      status: 'connected',
    })

    await sendSystemEmail(
      buildContainer({ findOne, tenantCredentials: { apiKey: 'mk_tenant', fromAddress: 'news@tenant.example' } }) as never,
      { ...instancePayload, tenantId: 'tenant-1', organizationId: 'org-1' },
    )

    const request = sentRequest(fetchMock)
    expect(request.authorization).toBe('Bearer mk_tenant')
    expect(request.body.from).toBe('news@tenant.example')
  })
})

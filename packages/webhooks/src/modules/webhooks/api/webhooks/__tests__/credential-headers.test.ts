/** @jest-environment node */

import { zodToJsonSchema } from '@open-mercato/shared/lib/openapi'
import { createCommandHarness } from '../../../__tests__/helpers/commandHarness'
import { webhookCreateSchema, webhookUpdateSchema } from '../../../data/validators'

const WEBHOOK_ID = '123e4567-e89b-42d3-a456-426614174000'
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'
const REDACTED = '••••••••'
const auth = { sub: 'user-1', tenantId: TENANT_ID, orgId: ORGANIZATION_ID }

let grantedFeatures: string[] = []
let webhookRecord: ReturnType<typeof makeEntity>
const userHasAllFeatures = jest.fn(async (_sub: string, required: string[]) =>
  required.every((feature) => grantedFeatures.includes(feature)),
)
const rbacService = { userHasAllFeatures, loadAcl: async () => ({ isSuperAdmin: false, features: [], organizations: null }) }
const { container: mockContainer, em: mockEm } = createCommandHarness((token) => (
  token === 'rbacService' ? rbacService : undefined
))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: async () => auth }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: async () => mockContainer }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  ...jest.requireActual<typeof import('@open-mercato/core/modules/directory/utils/organizationScope')>('@open-mercato/core/modules/directory/utils/organizationScope'),
  resolveOrganizationScopeForRequest: async () => ({
    tenantId: TENANT_ID,
    selectedId: ORGANIZATION_ID,
    filterIds: [ORGANIZATION_ID],
    allowedIds: [ORGANIZATION_ID],
  }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async () => webhookRecord,
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

import { POST, PUT } from '../route'

function makeEntity() {
  return {
    id: WEBHOOK_ID,
    name: 'Hook',
    url: 'https://example.com/hook',
    subscribedEvents: ['customers.person.created'],
    tenantId: TENANT_ID,
    organizationId: ORGANIZATION_ID,
    customHeaders: { Authorization: 'Bearer stored', 'x-source': 'qa' } as Record<string, string> | null,
    updatedAt: new Date('2026-06-01T10:00:00.000Z'),
  }
}

function send(method: 'POST' | 'PUT', body: unknown) {
  return new Request('http://localhost/api/webhooks', {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('PUT /api/webhooks credential header handling (issue #7237)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    grantedFeatures = ['webhooks.view', 'webhooks.manage']
    webhookRecord = makeEntity()
  })

  it('keeps the optional URL schema compatible for API clients', () => {
    const schema = zodToJsonSchema(webhookUpdateSchema)

    expect(schema).toMatchObject({ properties: { url: { type: 'string', format: 'uri' } } })
    expect(schema?.required ?? []).not.toContain('url')
  })

  it('keeps the stored value when the redaction marker is echoed', async () => {
    const response = await PUT(send('PUT', {
      id: WEBHOOK_ID,
      name: 'Renamed',
      url: 'about:blank',
      customHeaders: { Authorization: REDACTED, 'x-source': 'erp' },
    }))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ success: true })
    expect(webhookRecord.url).toBe(makeEntity().url)
    expect(webhookRecord.customHeaders).toEqual({ Authorization: 'Bearer stored', 'x-source': 'erp' })
    expect(webhookRecord.name).toBe('Renamed')
    expect(userHasAllFeatures).toHaveBeenCalledWith('user-1', ['webhooks.secrets'], {
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
    })
  })

  it('accepts snake_case field names and refuses unknown ones', async () => {
    const accepted = await PUT(send('PUT', { id: WEBHOOK_ID, subscribed_events: ['customers.person.updated'] }))
    expect(accepted.status).toBe(200)
    expect(webhookRecord.subscribedEvents).toEqual(['customers.person.updated'])

    const refused = await PUT(send('PUT', { id: WEBHOOK_ID, unknownField: true }))
    expect(refused.status).toBe(400)
  })

  it('returns 400 when the webhook id is missing', async () => {
    const response = await PUT(send('PUT', { name: 'Renamed' }))

    expect(response.status).toBe(400)
    expect(webhookRecord).toEqual(makeEntity())
  })

  it('throws a 400 and changes nothing for a marker without a stored value', async () => {
    const response = await PUT(send('PUT', { id: WEBHOOK_ID, name: 'Renamed', customHeaders: { 'x-token': REDACTED } }))

    expect(response.status).toBe(400)
    expect(webhookRecord).toEqual(makeEntity())
    expect(mockEm.commit).not.toHaveBeenCalled()
  })

  it('throws a 400 when stored credentials would follow a new host for a caller without webhooks.secrets', async () => {
    const response = await PUT(send('PUT', { id: WEBHOOK_ID, url: 'https://attacker.example.net/collect' }))

    expect(response.status).toBe(400)
    expect(webhookRecord).toEqual(makeEntity())
  })

  it('lets a webhooks.secrets holder move stored credentials to a new host', async () => {
    grantedFeatures = ['webhooks.view', 'webhooks.manage', 'webhooks.secrets']

    const response = await PUT(send('PUT', { id: WEBHOOK_ID, url: 'https://other.example.net/hook' }))

    expect(response.status).toBe(200)
    expect(webhookRecord.url).toBe('https://other.example.net/hook')
    expect(webhookRecord.customHeaders).toEqual(makeEntity().customHeaders)
  })
})

describe('POST /api/webhooks destination visibility', () => {
  it.each([false, true])('returns the destination according to scoped secret access (%s)', async (allowed) => {
    jest.clearAllMocks()
    grantedFeatures = allowed ? ['webhooks.manage', 'webhooks.secrets'] : ['webhooks.manage']
    const url = 'https://example.com/hook'

    const response = await POST(send('POST', { name: 'Hook', url, subscribedEvents: ['customers.person.created'] }))

    expect(response.status).toBe(201)
    await expect(response.json()).resolves.toEqual({
      id: WEBHOOK_ID,
      name: 'Hook',
      url: allowed ? url : 'about:blank',
      secret: expect.stringMatching(/^whsec_/),
      subscribedEvents: ['customers.person.created'],
      isActive: true,
    })
    expect(userHasAllFeatures).toHaveBeenCalledWith('user-1', ['webhooks.secrets'], {
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
    })
    expect(mockEm.create.mock.calls[0][1]).toMatchObject({
      url,
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      httpMethod: 'POST',
      maxRetries: 10,
      timeoutMs: 15000,
      autoDisableThreshold: 100,
    })
  })

  it('does not accept the redaction value as a new destination', () => {
    expect(webhookCreateSchema.safeParse({
      name: 'Webhook',
      url: 'about:blank',
      subscribedEvents: ['customers.person.created'],
    }).success).toBe(false)
  })
})

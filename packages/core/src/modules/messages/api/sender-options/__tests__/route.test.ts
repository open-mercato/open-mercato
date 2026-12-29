/** @jest-environment node */

const resolveMessageContextMock = jest.fn()
const resolveFeatureCheckContextMock = jest.fn()
const reportTelemetryErrorMock = jest.fn()

jest.mock('../../../lib/routeHelpers', () => ({
  resolveMessageContext: (...args: unknown[]) => resolveMessageContextMock(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: (...args: unknown[]) => resolveFeatureCheckContextMock(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => reportTelemetryErrorMock(...args),
}))

import { MESSAGES_COMPOSE_SENDER_OPTIONS_PROVIDER } from '../../../lib/composeSenderOptions'
import { GET } from '../route'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'

function makeContext(provider?: unknown) {
  return {
    ctx: {
      auth: { sub: userId, tenantId, orgId: organizationId },
      container: {
        resolve: jest.fn((name: string) => {
          if (name === MESSAGES_COMPOSE_SENDER_OPTIONS_PROVIDER) return provider
          return undefined
        }),
      },
    },
    scope: { tenantId, organizationId, userId },
  }
}

describe('GET /api/messages/sender-options', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resolveFeatureCheckContextMock.mockResolvedValue({
      organizationId,
      allowedOrganizationIds: [organizationId],
    })
  })

  it('returns 401 when unauthenticated', async () => {
    resolveMessageContextMock.mockResolvedValue({
      ctx: { auth: null, container: { resolve: jest.fn() } },
      scope: { tenantId: '', organizationId: null, userId: '' },
    })

    const res = await GET(new Request('http://localhost/api/messages/sender-options'))

    expect(res.status).toBe(401)
  })

  it('returns an empty list when no provider is registered', async () => {
    resolveMessageContextMock.mockResolvedValue(makeContext(undefined))

    const res = await GET(new Request('http://localhost/api/messages/sender-options'))

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ items: [] })
  })

  it('returns provider sender options with resolved organization feature scope', async () => {
    const selectedOrgId = '44444444-4444-4444-8444-444444444444'
    resolveFeatureCheckContextMock.mockResolvedValue({
      organizationId: selectedOrgId,
      allowedOrganizationIds: [selectedOrgId],
    })
    const items = [
      { id: 'chan-1', label: 'Work mail', description: 'me@example.com', isDefault: true, supportsAttachments: true },
    ]
    const provider = jest.fn(async () => items)
    resolveMessageContextMock.mockResolvedValue(makeContext(provider))

    const res = await GET(new Request('http://localhost/api/messages/sender-options'))

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ items })
    expect(provider).toHaveBeenCalledWith({
      tenantId,
      organizationId,
      featureOrganizationId: selectedOrgId,
      userId,
    })
  })

  it('returns an empty list without invoking the provider when organization scope is empty', async () => {
    resolveFeatureCheckContextMock.mockResolvedValue({
      organizationId: null,
      allowedOrganizationIds: [],
    })
    const provider = jest.fn(async () => [{ id: 'chan-1', label: 'Work mail' }])
    resolveMessageContextMock.mockResolvedValue(makeContext(provider))

    const res = await GET(new Request('http://localhost/api/messages/sender-options'))

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ items: [] })
    expect(provider).not.toHaveBeenCalled()
  })

  it('reports telemetry error and masks internal details when the provider throws', async () => {
    const provider = jest.fn(async () => {
      throw new Error('secret-db-connection-string')
    })
    resolveMessageContextMock.mockResolvedValue(makeContext(provider))

    const res = await GET(new Request('http://localhost/api/messages/sender-options'))

    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body).toEqual({ error: 'Failed to load sender options' })
    expect(JSON.stringify(body)).not.toContain('secret-db-connection-string')
    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        module: 'messages',
        code: 'messages.sender_options_provider_failed',
      }),
    )
  })
})

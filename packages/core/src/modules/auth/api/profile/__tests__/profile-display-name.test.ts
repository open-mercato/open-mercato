/** @jest-environment node */

import { GET } from '../route'

jest.mock('@open-mercato/core/bootstrap', () => ({ getCachedRateLimiterService: jest.fn() }))
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'

const TENANT_ID = '123e4567-e89b-12d3-a456-426614174001'
const ORG_ID = '123e4567-e89b-12d3-a456-426614174002'
const USER_ID = '123e4567-e89b-12d3-a456-426614174010'

const mockGetAuthFromRequest = jest.fn()
const mockFindOneWithDecryption = jest.fn()

const mockEm = { find: jest.fn(), findOne: jest.fn() }

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((req: Request) => mockGetAuthFromRequest(req)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    translate: (_key: string, fallback: string) => fallback,
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: jest.fn(),
}))

function profileRequest(): Request {
  return new Request('http://localhost/api/auth/profile', { method: 'GET' })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockGetAuthFromRequest.mockResolvedValue({
    sub: USER_ID,
    tenantId: TENANT_ID,
    orgId: ORG_ID,
    roles: ['admin'],
  })
})

describe('GET /api/auth/profile display name', () => {
  it('returns the stored display name alongside the email', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: USER_ID,
      email: 'ada@example.com',
      name: 'Ada Lovelace',
    })

    const response = await GET(profileRequest())
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toMatchObject({ email: 'ada@example.com', name: 'Ada Lovelace', roles: ['admin'] })
  })

  it('returns null when the user has no display name', async () => {
    mockFindOneWithDecryption.mockResolvedValue({ id: USER_ID, email: 'ada@example.com', name: null })

    const body = await (await GET(profileRequest())).json()

    expect(body.name).toBeNull()
    expect(body.email).toBe('ada@example.com')
  })

  it('normalises a blank display name to null rather than reporting an empty label', async () => {
    mockFindOneWithDecryption.mockResolvedValue({ id: USER_ID, email: 'ada@example.com', name: '   ' })

    const body = await (await GET(profileRequest())).json()

    expect(body.name).toBeNull()
  })

  it('trims surrounding whitespace from the stored name', async () => {
    mockFindOneWithDecryption.mockResolvedValue({ id: USER_ID, email: 'ada@example.com', name: '  Ada  ' })

    const body = await (await GET(profileRequest())).json()

    expect(body.name).toBe('Ada')
  })

  it('still requires authentication', async () => {
    mockGetAuthFromRequest.mockResolvedValue(null)

    const response = await GET(profileRequest())

    expect(response.status).toBe(401)
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })

  it('reads the bound user while returning only the API key roles', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'api_key:123e4567-e89b-12d3-a456-426614174099', isApiKey: true,
      userId: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID, roles: ['restricted-key'],
    })
    mockFindOneWithDecryption.mockResolvedValue({ id: USER_ID, name: 'Ada', email: 'ada@example.com' })

    const response = await GET(profileRequest())

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ name: 'Ada', email: 'ada@example.com', roles: ['restricted-key'], timezone: null, updatedAt: null })
    expect(mockFindOneWithDecryption).toHaveBeenLastCalledWith(mockEm, expect.anything(), {
      id: USER_ID, deletedAt: null, tenantId: TENANT_ID, organizationId: ORG_ID,
    }, undefined, { tenantId: TENANT_ID, organizationId: ORG_ID })
  })

  it.each([undefined, 'not-a-uuid'])('rejects a key with no usable user binding: %s', async (userId) => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'api_key:key', isApiKey: true, userId, tenantId: TENANT_ID, orgId: ORG_ID })
    const response = await GET(profileRequest())
    expect(response.status).toBe(403)
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })

  it('rejects a stale or out-of-scope user binding', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'api_key:key', isApiKey: true, userId: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID })
    mockFindOneWithDecryption.mockResolvedValue(null)
    expect((await GET(profileRequest())).status).toBe(403)
    expect(mockFindOneWithDecryption).toHaveBeenCalledTimes(1)
  })

  it('lets a key outage reach the dispatcher as a retryable 503 instead of a 400', async () => {
    mockFindOneWithDecryption.mockRejectedValue(new EncryptionUnavailableError({ retryAfterSeconds: 30 }))

    await expect(GET(profileRequest())).rejects.toBeInstanceOf(EncryptionUnavailableError)
  })
})

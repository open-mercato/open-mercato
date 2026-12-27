import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { EntityManager } from '@mikro-orm/postgresql'
import { ApiKeyVerificationRateLimitError } from '@open-mercato/shared/lib/auth/apiKeyVerificationRateLimit'
import polishMessages from '../../i18n/pl.json'
import { authenticateHttpApiKey } from '../http-api-key-auth'

const mockFindApiKey = jest.fn()
<<<<<<< HEAD
=======
const mockIsStaffTenantActive = jest.fn()
const mockIsSessionBoundApiKey = jest.fn()
const mockResolveVerifiedSessionKeyUserId = jest.fn()
>>>>>>> 78ef1aba6c (fix(sso): revoke session-bound API keys on SCIM deactivation (#14412))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  loadDictionary: async (locale: string) => locale === 'pl' ? polishMessages : {},
}))
jest.mock('@open-mercato/core/modules/api_keys/services/apiKeyService', () => ({
  findApiKeyBySecret: (...args: unknown[]) => mockFindApiKey(...args),
}))
<<<<<<< HEAD
=======
jest.mock('@open-mercato/core/modules/api_keys/services/sessionKeyRoles', () => ({
  isSessionBoundApiKey: (...args: unknown[]) => mockIsSessionBoundApiKey(...args),
  resolveVerifiedSessionKeyUserId: (...args: unknown[]) => mockResolveVerifiedSessionKeyUserId(...args),
}))
jest.mock('@open-mercato/core/modules/auth/lib/tenantEligibility', () => ({
  isStaffTenantActive: (...args: unknown[]) => mockIsStaffTenantActive(...args),
}))

beforeEach(() => {
  mockFindApiKey.mockReset()
  mockIsStaffTenantActive.mockReset()
  mockIsStaffTenantActive.mockResolvedValue(true)
  mockIsSessionBoundApiKey.mockReset()
  mockIsSessionBoundApiKey.mockReturnValue(false)
  mockResolveVerifiedSessionKeyUserId.mockReset()
  mockResolveVerifiedSessionKeyUserId.mockResolvedValue(null)
})
>>>>>>> 78ef1aba6c (fix(sso): revoke session-bound API keys on SCIM deactivation (#14412))

it.each([
  ['limited', 429, '2'],
  ['invalid', 401, null],
  ['unavailable', 503, '1'],
  ['container unavailable', 503, '1'],
] as const)('MCP HTTP authentication distinguishes %s without exposing credential details', async (outcome, status, retryAfter) => {
  if (outcome === 'limited') mockFindApiKey.mockRejectedValue(new ApiKeyVerificationRateLimitError(1200))
  else if (outcome === 'unavailable') mockFindApiKey.mockRejectedValue(new Error('lookup failure details'))
  else mockFindApiKey.mockResolvedValue(null)
  const entityManager = {} as EntityManager
  const resolveEntityManager = () => {
    if (outcome === 'container unavailable') throw new Error('lookup failure details')
    return entityManager
  }
  const server = createServer(async (request, response) => {
    const record = await authenticateHttpApiKey(resolveEntityManager, 'omk_test.secret', response, request.headers['accept-language'])
    if (record) response.end('authenticated')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address() as AddressInfo
    const response = await fetch(`http://127.0.0.1:${port}`, { headers: { 'accept-language': 'pl-PL, en;q=0.5' } })
    expect(response.headers.get('x-om-api-key-verification-throttled')).toBe(outcome === 'limited' ? '1' : null)
    expect(response.status).toBe(status)
    expect(response.headers.get('retry-after')).toBe(retryAfter)
    const body = await response.text()
    if (outcome === 'limited') {
      expect(JSON.parse(body)).toEqual({ error: polishMessages['ai_assistant.errors.apiKeyVerificationThrottled'] })
    }
    expect(body).not.toContain('omk_test.secret')
    expect(body).not.toContain('lookup failure details')
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
})
<<<<<<< HEAD
=======

it('does not invoke onReject when the API key and tenant are valid', async () => {
  mockFindApiKey.mockResolvedValue({ id: 'key-1', tenantId: 'tenant-1' })
  mockIsStaffTenantActive.mockResolvedValue(true)
  const onReject = jest.fn()
  const server = createServer(async (request, response) => {
    const record = await authenticateHttpApiKey(
      () => ({} as EntityManager),
      'omk_12345678.secret',
      response,
      request.headers['accept-language'],
      { onReject },
    )
    if (record) response.end('authenticated')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address() as AddressInfo
    const response = await fetch(`http://127.0.0.1:${port}`)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('authenticated')
    expect(onReject).not.toHaveBeenCalled()
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
})

it('rejects a session-bound API key with 401 when its owner fails verification (e.g. SCIM deactivation)', async () => {
  mockFindApiKey.mockResolvedValue({ id: 'key-session-1', tenantId: 'tenant-1', sessionUserId: 'user-1' })
  mockIsStaffTenantActive.mockResolvedValue(true)
  mockIsSessionBoundApiKey.mockReturnValue(true)
  mockResolveVerifiedSessionKeyUserId.mockResolvedValue(null)
  const onReject = jest.fn()
  const server = createServer(async (request, response) => {
    const record = await authenticateHttpApiKey(
      () => ({} as EntityManager),
      'omk_12345678.secret',
      response,
      request.headers['accept-language'],
      { onReject },
    )
    if (record) response.end('authenticated')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address() as AddressInfo
    const englishResponse = await fetch(`http://127.0.0.1:${port}`)
    expect(englishResponse.status).toBe(401)
    expect(await englishResponse.json()).toEqual({ error: 'Invalid or expired API key' })

    const polishResponse = await fetch(`http://127.0.0.1:${port}`, {
      headers: { 'accept-language': 'pl-PL, en;q=0.5' },
    })
    expect(polishResponse.status).toBe(401)
    expect(await polishResponse.json()).toEqual({
      error: polishMessages['ai_assistant.errors.invalidOrExpiredApiKey'],
    })
    expect(onReject).toHaveBeenCalledWith('invalid_or_expired')
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
})
>>>>>>> 78ef1aba6c (fix(sso): revoke session-bound API keys on SCIM deactivation (#14412))

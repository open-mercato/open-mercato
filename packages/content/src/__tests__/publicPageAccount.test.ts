import { signJwt } from '@open-mercato/shared/lib/auth/jwt'
import { resolvePublicPageAccount } from '../modules/content/lib/publicPageAccount'

const mockCookies = jest.fn()
const mockCanonicalAuth = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/kms-driver', () => ({ isKmsDriverError: () => false }))
jest.mock('next/headers.js', () => ({ cookies: () => mockCookies(), headers: async () => new Headers() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/core/modules/auth/lib/sessionIntegrity', () => ({
  resolveCanonicalStaffAuthContext: (...args: unknown[]) => mockCanonicalAuth(...args),
}))
jest.mock('@open-mercato/shared/lib/db/runtime', () => ({
  runWithDatabaseExecutionContext: (_context: unknown, run: () => unknown) => run(),
}))

const container = { resolve: jest.fn() } as unknown as NonNullable<Parameters<typeof resolvePublicPageAccount>[0]>
const staff = { sub: 'staff-a', tenantId: 'tenant-a', orgId: 'org-a' }
const originalSecret = process.env.JWT_SECRET

beforeAll(() => { process.env.JWT_SECRET = 'content-account-regression-test-only' })
afterAll(() => {
  if (originalSecret === undefined) delete process.env.JWT_SECRET
  else process.env.JWT_SECRET = originalSecret
})
beforeEach(() => {
  jest.clearAllMocks()
  mockCanonicalAuth.mockResolvedValue(staff)
})

function setCookies(values: Record<string, string>) {
  mockCookies.mockResolvedValue({ get: (name: string) => values[name] ? { value: values[name] } : undefined })
}

it('resolves a canonical staff session anew for each request', async () => {
  setCookies({ auth_token: signJwt(staff) })
  expect(await resolvePublicPageAccount(container)).toBe(true)
  expect(mockCanonicalAuth).toHaveBeenCalledTimes(1)
  setCookies({})
  expect(await resolvePublicPageAccount(container)).toBe(false)
  setCookies({ auth_token: signJwt(staff) })
  mockCanonicalAuth.mockResolvedValueOnce(null)
  expect(await resolvePublicPageAccount(container)).toBe(false)
  expect(mockCanonicalAuth).toHaveBeenCalledTimes(2)
})

it.each([
  ['expired', () => ({ auth_token: signJwt(staff, { expiresInSec: -60 }) })],
  ['invalid', () => ({ auth_token: 'invalid' })],
  ['portal cookie', () => ({ customer_auth_token: signJwt({ ...staff, type: 'customer' }, { audience: 'customer' }) })],
  ['portal token in staff cookie', () => ({ auth_token: signJwt({ ...staff, type: 'customer' }) })],
  ['customer audience', () => ({ auth_token: signJwt(staff, { audience: 'customer' }) })],
  ['MFA pending', () => ({ auth_token: signJwt({ ...staff, mfa_pending: true }) })],
  ['API key context', () => ({ auth_token: signJwt({ ...staff, isApiKey: true }) })],
])('does not show staff actions for %s', async (_name, cookies) => {
  setCookies(cookies())
  expect(await resolvePublicPageAccount(container)).toBe(false)
  expect(mockCanonicalAuth).not.toHaveBeenCalled()
})

it('keeps the public page available when session storage is unavailable', async () => {
  mockCookies.mockRejectedValueOnce(new Error('[internal] No request store'))
  expect(await resolvePublicPageAccount(null)).toBe(false)
})


it('does not share authentication results between overlapping requests', async () => {
  const staffCookies = { get: (name: string) => name === 'auth_token' ? { value: signJwt(staff) } : undefined }
  mockCookies.mockResolvedValueOnce(staffCookies).mockResolvedValueOnce({ get: () => undefined })
  expect(await Promise.all([resolvePublicPageAccount(container), resolvePublicPageAccount(container)])).toEqual([true, false])
})

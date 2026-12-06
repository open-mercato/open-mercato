const mockFindVerified = jest.fn()
const mockFindActive = jest.fn()
const mockInitiateLogin = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'hrdService') return { findVerifiedConfigByEmailDomain: mockFindVerified, findActiveConfigByEmailDomain: mockFindActive }
      return { initiateLogin: mockInitiateLogin }
    },
  }),
}))
jest.mock('../../services/ssoService', () => ({ SsoService: class {} }))
jest.mock('../../services/hrdService', () => ({ HrdService: class {} }))
jest.mock('../../events', () => ({ emitSsoEvent: jest.fn(async () => undefined) }))

import { POST as hrd } from '../hrd/route'
import { GET as initiate } from '../initiate/route'
import { issueHrdHandoff } from '../../lib/hrd-handoff'

const configId = '33333333-3333-4333-8333-333333333333'
const otherConfigId = '44444444-4444-4444-8444-444444444444'
const tenantId = '55555555-5555-4555-8555-555555555555'
const ENV_KEYS = ['OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION', 'OM_SSO_LEGACY_INITIATION', 'JWT_SECRET'] as const
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))

function hrdRequest(body: Record<string, unknown>) {
  return new Request('https://app.example/api/sso/hrd', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('SSO discovery and initiation under domain ownership enforcement (#10684)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION
    delete process.env.OM_SSO_LEGACY_INITIATION
    process.env.JWT_SECRET = 'test-secret-for-hrd-initiate-0123456789'
    mockInitiateLogin.mockResolvedValue({ redirectUrl: 'https://idp.example/authorize', stateCookie: 'encrypted-state' })
  })
  afterAll(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
  })

  it('answers hasSso:false for a domain with no verified claim in scope and narrows by the selected tenant', async () => {
    mockFindVerified.mockResolvedValue(null)
    const response = await hrd(hrdRequest({ email: 'alice@victimcorp.com', tenantId }))
    expect(await response.json()).toEqual({ hasSso: false })
    expect(mockFindVerified).toHaveBeenCalledWith('alice@victimcorp.com', tenantId)
    expect(mockFindActive).not.toHaveBeenCalled()
  })

  it('returns a signed handoff for a verified match and only sets the legacy cookie when the bridge is on', async () => {
    mockFindVerified.mockResolvedValue({ config: { id: configId, protocol: 'oidc' }, domain: 'victimcorp.com' })
    const plain = await hrd(hrdRequest({ email: 'alice@victimcorp.com' }))
    const body = await plain.json() as { hasSso: boolean; configId: string; handoff: string }
    expect(body).toMatchObject({ hasSso: true, configId, protocol: 'oidc' })
    expect(typeof body.handoff).toBe('string')
    expect(plain.cookies.get('sso_hrd_binding')).toBeUndefined()

    process.env.OM_SSO_LEGACY_INITIATION = 'true'
    const legacy = await hrd(hrdRequest({ email: 'alice@victimcorp.com' }))
    expect(legacy.cookies.get('sso_hrd_binding')?.httpOnly).toBe(true)
  })

  it('refuses configuration-ID-only initiation and initiation with a handoff for another configuration', async () => {
    const bare = await initiate(new Request(`https://app.example/api/sso/initiate?configId=${configId}`))
    expect(bare.headers.get('location')).toBe('https://app.example/login?error=sso_failed')

    const foreign = issueHrdHandoff({ configId: otherConfigId, domain: 'victimcorp.com', tenantId: null })
    const mismatched = await initiate(new Request(`https://app.example/api/sso/initiate?configId=${configId}&handoff=${encodeURIComponent(foreign)}`))
    expect(mismatched.headers.get('location')).toBe('https://app.example/login?error=sso_failed')
    expect(mockInitiateLogin).not.toHaveBeenCalled()
  })

  it('passes the bound domain and tenant to initiation for a valid handoff', async () => {
    const handoff = issueHrdHandoff({ configId, domain: 'victimcorp.com', tenantId })
    const response = await initiate(new Request(`https://app.example/api/sso/initiate?configId=${configId}&handoff=${encodeURIComponent(handoff)}`))
    expect(response.headers.get('location')).toBe('https://idp.example/authorize')
    expect(mockInitiateLogin).toHaveBeenCalledWith(configId, '/backend', 'https://app.example/api/sso/callback/oidc', { domain: 'victimcorp.com', tenantId })
  })

  it('accepts the legacy HRD cookie only when the bridge is enabled and rejects an explicit invalid handoff', async () => {
    const handoff = issueHrdHandoff({ configId, domain: 'victimcorp.com', tenantId: null })
    const withCookie = (query: string) => new Request(`https://app.example/api/sso/initiate?${query}`, {
      headers: { cookie: `sso_hrd_binding=${encodeURIComponent(handoff)}` },
    })

    const off = await initiate(withCookie(`configId=${configId}`))
    expect(off.headers.get('location')).toBe('https://app.example/login?error=sso_failed')

    process.env.OM_SSO_LEGACY_INITIATION = 'true'
    const on = await initiate(withCookie(`configId=${configId}`))
    expect(on.headers.get('location')).toBe('https://idp.example/authorize')
    expect(on.cookies.get('sso_hrd_binding')?.value).toBe('')

    const invalidExplicit = await initiate(withCookie(`configId=${configId}&handoff=forged`))
    expect(invalidExplicit.headers.get('location')).toBe('https://app.example/login?error=sso_failed')
  })

  it('keeps pre-cutover discovery and configuration-ID initiation in compatibility mode', async () => {
    process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION = 'true'
    mockFindActive.mockResolvedValue({ id: configId, protocol: 'oidc' })
    const discovery = await hrd(hrdRequest({ email: 'alice@legacy.com' }))
    expect(await discovery.json()).toEqual({ hasSso: true, configId, protocol: 'oidc' })

    const response = await initiate(new Request(`https://app.example/api/sso/initiate?configId=${configId}`))
    expect(response.headers.get('location')).toBe('https://idp.example/authorize')
    expect(mockInitiateLogin).toHaveBeenCalledWith(configId, '/backend', 'https://app.example/api/sso/callback/oidc')
  })
})

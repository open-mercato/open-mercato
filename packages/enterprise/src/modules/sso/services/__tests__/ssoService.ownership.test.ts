const findOneWithDecryption = jest.fn()
const decryptStateCookie = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
  findWithDecryption: jest.fn(),
}))
jest.mock('../../lib/state-cookie', () => ({
  decryptStateCookie: (...args: unknown[]) => decryptStateCookie(...args),
  encryptStateCookie: jest.fn(() => 'encrypted'),
  createFlowState: jest.fn((params: Record<string, unknown>) => ({ state: { state: 's', nonce: 'n', codeVerifier: 'v', ...params } })),
}))
jest.mock('../../events', () => ({ emitSsoEvent: jest.fn(async () => undefined) }))

import { SsoService } from '../ssoService'

const savedCompat = process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION

function buildService(emFindOne: jest.Mock) {
  const provider = { handleCallback: jest.fn(), buildAuthUrl: jest.fn(async () => 'https://idp.example/authorize') }
  const service = new SsoService(
    { findOne: emFindOne } as never,
    { resolve: () => provider } as never,
    { resolveUser: jest.fn() } as never,
    {} as never,
    {} as never,
    { invalidateUserCache: jest.fn() } as never,
  )
  return { service, provider }
}

describe('SsoService domain ownership binding (#10684)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION
  })
  afterAll(() => {
    if (savedCompat === undefined) delete process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION
    else process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION = savedCompat
  })

  it('refuses unbound initiation and an initiation whose domain claim is not verified', async () => {
    const { service, provider } = buildService(jest.fn(async () => null))
    await expect(service.initiateLogin('config-1', '/backend', 'https://app/callback')).rejects.toThrow('verified discovery binding')
    await expect(service.initiateLogin('config-1', '/backend', 'https://app/callback', { domain: 'victimcorp.com', tenantId: null }))
      .rejects.toThrow('not eligible')
    expect(provider.buildAuthUrl).not.toHaveBeenCalled()
  })

  it('rejects a callback whose flow state was not bound to a verified domain', async () => {
    decryptStateCookie.mockReturnValue({ state: 'flow-state', nonce: 'n', codeVerifier: 'v', configId: 'config-1', returnUrl: '/backend' })
    const { service, provider } = buildService(jest.fn())
    await expect(service.handleOidcCallback({ state: 'flow-state' }, 'cookie', 'https://app/callback')).rejects.toThrow('not bound to a verified domain')
    expect(provider.handleCallback).not.toHaveBeenCalled()
  })

  it('rejects a callback when the bound claim was released after initiation', async () => {
    decryptStateCookie.mockReturnValue({
      state: 'flow-state', nonce: 'n', codeVerifier: 'v', configId: 'config-1', returnUrl: '/backend', domain: 'victimcorp.com', tenantId: null,
    })
    const { service, provider } = buildService(jest.fn(async () => null))
    await expect(service.handleOidcCallback({ state: 'flow-state' }, 'cookie', 'https://app/callback')).rejects.toThrow('no longer eligible')
    expect(provider.handleCallback).not.toHaveBeenCalled()
  })
})

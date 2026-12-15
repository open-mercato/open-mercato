/** @jest-environment node */

import fs from 'node:fs/promises'

const runtimeAccessSpy = jest.spyOn(fs, 'access')

const tenantId = 'c0d21744-50e1-46ac-bf86-f3e2ab6b78a1'
const organizationId = '701ab616-9386-4476-add3-bd58020ffaa1'
const mockFindWithDecryption = jest.fn()
const authServiceMock = {
  verifyPassword: jest.fn(async (user: { email: string }) => user.email !== 'employee@acme.com'),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: () => authServiceMock }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

const originalEnv = { ...process.env }

async function loadRoute() {
  let route: typeof import('@open-mercato/core/modules/auth/api/demo-accounts') | undefined
  jest.isolateModules(() => {
    route = require('@open-mercato/core/modules/auth/api/demo-accounts')
  })
  if (!route) throw new Error('[internal] route not loaded')
  return route
}

describe('GET /api/auth/demo-accounts', () => {
  beforeEach(() => {
    process.env = { ...originalEnv, NODE_ENV: 'development' }
    delete process.env.OM_INIT_SUPERADMIN_EMAIL
    delete process.env.OM_INIT_SUPERADMIN_PASSWORD
    delete process.env.OM_INIT_ADMIN_EMAIL
    delete process.env.OM_INIT_ADMIN_PASSWORD
    delete process.env.OM_INIT_EMPLOYEE_EMAIL
    delete process.env.OM_INIT_EMPLOYEE_PASSWORD
    delete process.env.OM_PREVIEW_DEPLOYMENT
    delete process.env.DEMO_MODE
    delete process.env.OM_TEST_MODE
    delete process.env.OM_INTEGRATION_TEST
    delete process.env.DEPLOY_ENV
    delete process.env.APP_URL
    delete process.env.NEXT_PUBLIC_APP_URL
    process.env.OM_LOGIN_DEMO_ACCOUNTS = 'true'
    process.env.OM_LOGIN_DEMO_TENANT_ID = tenantId
    process.env.OM_LOGIN_DEMO_ORGANIZATION_ID = organizationId
    jest.clearAllMocks()
    runtimeAccessSpy.mockResolvedValue(undefined)
    authServiceMock.verifyPassword.mockImplementation(async (user: { email: string }) => user.email !== 'employee@acme.com')
    mockFindWithDecryption.mockResolvedValue([
      { email: 'superadmin@acme.com' },
      { email: 'admin@acme.com' },
      { email: 'employee@acme.com' },
    ])
  })

  afterAll(() => {
    process.env = originalEnv
    runtimeAccessSpy.mockRestore()
  })

  it('returns only accounts that still accept the default password along with local guidance', async () => {
    const { GET } = await loadRoute()
    const body = await (await GET(new Request('http://localhost:3000/api/auth/demo-accounts'))).json()
    expect(body.accounts.map((account: { email: string }) => account.email)).toEqual(['superadmin@acme.com', 'admin@acme.com'])
    expect(body.localDevGuidance).toMatchObject({
      setupLogPattern: '.mercato/logs/*-dev-setup-runner.log',
      hasCustomInitPasswords: false,
      hasScopedDemoAccounts: true,
    })
  })

  it('skips accounts that resolve to more than one user', async () => {
    mockFindWithDecryption.mockResolvedValue([
      { email: 'superadmin@acme.com' },
      { email: 'admin@acme.com' },
      { email: 'admin@acme.com' },
    ])
    const { GET } = await loadRoute()
    const body = await (await GET()).json()
    expect(body.accounts.map((account: { role: string }) => account.role)).toEqual(['superadmin'])
  })

  it('queries only the configured tenant and organization', async () => {
    const { GET } = await loadRoute()
    await GET()
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(1)
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ tenantId, organizationId, deletedAt: null, isConfirmed: true }),
      undefined,
      { tenantId, organizationId },
    )
  })

  it('returns an empty account list with local guidance without a configured scope', async () => {
    delete process.env.OM_LOGIN_DEMO_ORGANIZATION_ID
    const { GET } = await loadRoute()
    const body = await (await GET()).json()
    expect(body.accounts).toEqual([])
    expect(body.localDevGuidance).toMatchObject({
      hasCustomInitPasswords: false,
      hasScopedDemoAccounts: false,
    })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('never exposes custom OM_INIT_*_PASSWORD overrides and flags custom passwords in guidance', async () => {
    process.env.OM_INIT_ADMIN_PASSWORD = 'custom-dev-admin-password'
    authServiceMock.verifyPassword.mockImplementation(async (user: { email: string }, password?: string) => {
      return user.email === 'superadmin@acme.com' && password === 'secret'
    })
    const { GET } = await loadRoute()
    const body = await (await GET()).json()
    expect(body.accounts).toEqual([
      { role: 'superadmin', email: 'superadmin@acme.com', password: 'secret' },
    ])
    expect(JSON.stringify(body)).not.toContain('custom-dev-admin-password')
    expect(body.localDevGuidance?.hasCustomInitPasswords).toBe(true)
  })

  it('returns an empty list and no guidance in production, preview, or non-local requests without touching the database', async () => {
    process.env.NODE_ENV = 'production'
    const { GET } = await loadRoute()
    expect(await (await GET()).json()).toEqual({ accounts: [], demoMode: true })
    expect(runtimeAccessSpy).not.toHaveBeenCalled()
    expect(mockFindWithDecryption).not.toHaveBeenCalled()

    process.env.NODE_ENV = 'development'
    process.env.OM_PREVIEW_DEPLOYMENT = '1'
    expect(await (await GET()).json()).toEqual({ accounts: [], demoMode: false })

    delete process.env.OM_PREVIEW_DEPLOYMENT
    const forwardedRequest = new Request('http://localhost:3000/api/auth/demo-accounts', {
      headers: { 'x-forwarded-host': 'qa1.openmercato.com' },
    })
    expect(await (await GET(forwardedRequest)).json()).toEqual({ accounts: [], demoMode: false })

    const forwardedForRequest = new Request('http://localhost:3000/api/auth/demo-accounts', {
      headers: { 'x-forwarded-for': '203.0.113.42' },
    })
    expect(await (await GET(forwardedForRequest)).json()).toEqual({ accounts: [], demoMode: false })

    const realIpRequest = new Request('http://localhost:3000/api/auth/demo-accounts', {
      headers: { 'x-real-ip': '198.51.100.9' },
    })
    expect(await (await GET(realIpRequest)).json()).toEqual({ accounts: [], demoMode: false })

    const cfIpRequest = new Request('http://localhost:3000/api/auth/demo-accounts', {
      headers: { 'cf-connecting-ip': '192.0.2.15' },
    })
    expect(await (await GET(cfIpRequest)).json()).toEqual({ accounts: [], demoMode: false })

    const rfcForwardedIpRequest = new Request('http://localhost:3000/api/auth/demo-accounts', {
      headers: { forwarded: 'for=203.0.113.42;host=localhost:3000' },
    })
    expect(await (await GET(rfcForwardedIpRequest)).json()).toEqual({ accounts: [], demoMode: false })

    const rfcForwardedHostRequest = new Request('http://localhost:3000/api/auth/demo-accounts', {
      headers: { forwarded: 'for=127.0.0.1;host=qa1.openmercato.com' },
    })
    expect(await (await GET(rfcForwardedHostRequest)).json()).toEqual({ accounts: [], demoMode: false })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('continues serving verified demo accounts for loopback forwarded requests', async () => {
    const { GET } = await loadRoute()
    const loopbackForwardedRequest = new Request('http://localhost:3000/api/auth/demo-accounts', {
      headers: {
        'x-forwarded-for': '127.0.0.1',
        'x-real-ip': '::ffff:127.0.0.1',
        forwarded: 'for="[::1]:54321";host="localhost:3000"',
      },
    })
    const body = await (await GET(loopbackForwardedRequest)).json()
    expect(body.accounts.map((account: { email: string }) => account.email)).toEqual([
      'superadmin@acme.com',
      'admin@acme.com',
    ])
    expect(body.localDevGuidance).toMatchObject({ hasScopedDemoAccounts: true })
  })

  it('does not flag a demo instance when DEMO_MODE is off', async () => {
    process.env.NODE_ENV = 'production'
    process.env.DEMO_MODE = 'false'
    const { GET } = await loadRoute()
    expect(await (await GET()).json()).toEqual({ accounts: [], demoMode: false })
  })
})

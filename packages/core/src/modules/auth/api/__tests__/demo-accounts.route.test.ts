/** @jest-environment node */

const authServiceMock = {
  findUsersByEmail: jest.fn(async (email: string) => [{ id: email, email }]),
  verifyPassword: jest.fn(async (user: { email: string }) => user.email !== 'employee@acme.com'),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: () => authServiceMock }),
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
    delete process.env.OM_LOGIN_DEMO_ACCOUNTS
    jest.clearAllMocks()
  })

  afterAll(() => {
    process.env = originalEnv
  })

  it('returns only accounts that still accept the default password', async () => {
    const { GET } = await loadRoute()
    const body = await (await GET()).json()
    expect(body.accounts.map((account: { email: string }) => account.email)).toEqual(['superadmin@acme.com', 'admin@acme.com'])
  })

  it('skips accounts that resolve to more than one user', async () => {
    authServiceMock.findUsersByEmail.mockImplementation(async (email: string) => (
      email === 'admin@acme.com' ? [{ id: 'a', email }, { id: 'b', email }] : [{ id: email, email }]
    ))
    const { GET } = await loadRoute()
    const body = await (await GET()).json()
    expect(body.accounts.map((account: { role: string }) => account.role)).toEqual(['superadmin'])
  })

  it('returns an empty list in production without touching the database', async () => {
    process.env.NODE_ENV = 'production'
    const { GET } = await loadRoute()
    const body = await (await GET()).json()
    expect(body.accounts).toEqual([])
    expect(authServiceMock.findUsersByEmail).not.toHaveBeenCalled()
  })
})

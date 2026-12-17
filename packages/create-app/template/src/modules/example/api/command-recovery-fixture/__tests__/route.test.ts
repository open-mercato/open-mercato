import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { POST } from '../route'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))

const request = () => new Request('http://localhost/api/example/command-recovery-fixture', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'begin' }),
})

describe('native recovery fixture guard', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    jest.replaceProperty(process, 'env', { ...process.env })
    process.env.OM_INTEGRATION_TEST = '1'
    process.env.OM_TEST_MODE = '1'
    process.env.OM_ENABLE_TEST_COMMAND_RECOVERY_FIXTURE = '1'
  })
  afterEach(() => jest.restoreAllMocks())

  it.each(['OM_INTEGRATION_TEST', 'OM_TEST_MODE', 'OM_ENABLE_TEST_COMMAND_RECOVERY_FIXTURE'])(
    'returns 404 before authentication, DI or writes when %s is absent', async (flag) => {
      delete process.env[flag]
      expect((await POST(request())).status).toBe(404)
      expect(getAuthFromRequest).not.toHaveBeenCalled()
      expect(createRequestContainer).not.toHaveBeenCalled()
    },
  )

  it.each([null, { sub: 'user' }, { tenantId: 'tenant' }])('refuses incomplete authentication without DI or writes (%j)', async (auth) => {
    jest.mocked(getAuthFromRequest).mockResolvedValue(auth)
    expect((await POST(request())).status).toBe(401)
    expect(createRequestContainer).not.toHaveBeenCalled()
  })

  it('refuses unsupported actions and caller-supplied scope before DI or writes', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'user', tenantId: 'tenant', orgId: 'org' })
    const invalid = new Request(request(), { body: JSON.stringify({ action: 'sql', operationId: 'not-a-uuid', tenantId: 'foreign' }) })
    expect((await POST(invalid)).status).toBe(422)
    expect(createRequestContainer).not.toHaveBeenCalled()
  })
})

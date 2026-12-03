import { resetBotAuthCacheForTests } from '../bot-auth'
import { isTeamsFakeConnectorEnabled, TEAMS_FAKE_CONNECTOR_ENV } from '../fake-connector'
import { channelTeamsHealthCheck } from '../health'

const credentials = {
  appId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  clientSecret: 'super-secret-value',
  entraTenantId: '11111111-2222-3333-4444-555555555555',
}
const scope = { tenantId: 't1', organizationId: 'o1' }

describe('channelTeamsHealthCheck', () => {
  let fetchMock: jest.SpyInstance
  const originalNodeEnv = process.env.NODE_ENV
  beforeEach(() => {
    resetBotAuthCacheForTests()
    delete process.env[TEAMS_FAKE_CONNECTOR_ENV]
    fetchMock = jest.spyOn(globalThis, 'fetch')
  })
  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv
    delete process.env[TEAMS_FAKE_CONNECTOR_ENV]
    jest.restoreAllMocks()
  })

  it('is healthy when a token is issued', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 }))
    const result = await channelTeamsHealthCheck.check(credentials, scope)
    expect(result.status).toBe('healthy')
    expect(JSON.stringify(result)).not.toContain('super-secret-value')
    expect(JSON.stringify(result)).not.toContain('tok"')
  })

  it('is unhealthy when Entra rejects the credentials', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'invalid_client' }), { status: 401 }))
    const result = await channelTeamsHealthCheck.check(credentials, scope)
    expect(result).toMatchObject({ status: 'unhealthy', details: { reason: 'token_rejected', status: 401 } })
    expect(JSON.stringify(result)).not.toContain('super-secret-value')
  })

  it('is degraded when the token endpoint is unavailable', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'))
    const result = await channelTeamsHealthCheck.check(credentials, scope)
    expect(result).toMatchObject({ status: 'degraded', details: { reason: 'token_endpoint_unavailable' } })
  })

  it('is unhealthy for malformed credentials without calling Entra', async () => {
    const result = await channelTeamsHealthCheck.check({ appId: 'nope' }, scope)
    expect(result).toMatchObject({ status: 'unhealthy', details: { reason: 'invalid_credentials' } })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('is degraded in fake mode without calling Entra', async () => {
    process.env[TEAMS_FAKE_CONNECTOR_ENV] = '1'
    const result = await channelTeamsHealthCheck.check(credentials, scope)
    expect(result).toMatchObject({ status: 'degraded', details: { fakeConnector: true } })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('surfaces the fake flag as degraded under NODE_ENV=production too (push precedent)', async () => {
    process.env[TEAMS_FAKE_CONNECTOR_ENV] = '1'
    process.env.NODE_ENV = 'production'
    expect(isTeamsFakeConnectorEnabled()).toBe(true)
    const result = await channelTeamsHealthCheck.check(credentials, scope)
    expect(result).toMatchObject({ status: 'degraded', details: { fakeConnector: true } })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('is off without the flag', () => {
    expect(isTeamsFakeConnectorEnabled()).toBe(false)
  })
})

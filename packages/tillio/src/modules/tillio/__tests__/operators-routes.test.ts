import { POST } from '../api/operators/route'
import { DELETE } from '../api/operators/[id]/route'
import { TillioApiError } from '../lib/errors'
import { TillioRevocationFailedError } from '../lib/operators'

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: jest.fn(),
}))
const { resolveAuthorizedOrganizationIdForRequest } = jest.requireMock('@open-mercato/core/modules/directory/utils/organizationScope')
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({ runRouteMutationGuards: jest.fn() }))
jest.mock('../lib/operators', () => ({
  ...jest.requireActual('../lib/operators'),
  attachOperator: jest.fn(),
  detachOperator: jest.fn(),
  readTillioIntegrationState: jest.fn(),
  resolveEnvironment: jest.fn(),
}))

const { getAuthFromRequest } = jest.requireMock('@open-mercato/shared/lib/auth/server')
const { createRequestContainer } = jest.requireMock('@open-mercato/shared/lib/di/container')
const { runRouteMutationGuards } = jest.requireMock('@open-mercato/shared/lib/crud/route-mutation-guard')
const {
  attachOperator,
  detachOperator,
  readTillioIntegrationState,
  resolveEnvironment,
} = jest.requireMock('../lib/operators')

const auth = { sub: 'user-1', tenantId: 'tn', orgId: 'org' }
const originalAppUrl = process.env.APP_URL
const runAfterSuccess = jest.fn()

beforeEach(() => {
  jest.clearAllMocks()
  process.env.APP_URL = 'https://app.example.com'
  getAuthFromRequest.mockResolvedValue(auth)
  resolveAuthorizedOrganizationIdForRequest.mockResolvedValue('org')
  createRequestContainer.mockResolvedValue({
    resolve: (name: string) => {
      if (name === 'integrationCredentialsService') return {}
      if (name === 'em') return {
        config: { get: () => ({ max: 2 }) },
        fork: () => ({
          transactional: async (run: (transaction: { execute: () => Promise<Array<{ locked: boolean }>> }) => Promise<unknown>) =>
            run({ execute: async () => [{ locked: true }] }),
        }),
      }
      throw new Error(`Unexpected dependency: ${name}`)
    },
  })
  runRouteMutationGuards.mockResolvedValue({
    ok: true,
    runAfterSuccess,
  })
  resolveEnvironment.mockResolvedValue({
    apiUrl: 'https://provider.example.com',
    apiKey: 'api-key',
    tenantSystemId: 'OM-x',
    timeZone: 'Europe/Warsaw',
  })
  readTillioIntegrationState.mockResolvedValue({ enabled: true, healthy: true })
})

afterAll(() => {
  if (originalAppUrl === undefined) delete process.env.APP_URL
  else process.env.APP_URL = originalAppUrl
})

describe('Tillio operator API diagnostics', () => {
  it('waits for a winning detach to persist before a concurrent request reads operator state', async () => {
    let releaseSave: () => void = () => undefined
    const saveGate = new Promise<void>((resolve) => { releaseSave = resolve })
    let transactionTail = Promise.resolve()
    const execute = jest.fn().mockResolvedValue([{ locked: true }])
    const em = {
      config: { get: () => ({ max: 2 }) },
      fork: () => em,
      transactional: <Result>(run: (transaction: { execute: typeof execute }) => Promise<Result>) => {
        const result = transactionTail.then(() => run({ execute }))
        transactionTail = result.then(() => undefined, () => undefined)
        return result
      },
    }
    createRequestContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'integrationCredentialsService') return {}
        if (name === 'em') return em
        throw new Error(`[internal] Unexpected dependency: ${name}`)
      },
    })
    detachOperator.mockImplementationOnce(async () => {
      await saveGate
      return { ok: true, detached: true, revoked: true }
    }).mockResolvedValueOnce({ ok: true, detached: false, revoked: false })

    const winning = DELETE(
      new Request('http://localhost/api/tillio/operators/ringostat-1', { method: 'DELETE' }),
      { params: { id: 'ringostat-1' } },
    )
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(detachOperator).toHaveBeenCalledTimes(1)
    let concurrentSettled = false
    const concurrent = DELETE(
      new Request('http://localhost/api/tillio/operators/ringostat-1', { method: 'DELETE' }),
      { params: { id: 'ringostat-1' } },
    ).then((response) => {
      concurrentSettled = true
      return response
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(concurrentSettled).toBe(false)
    expect(detachOperator).toHaveBeenCalledTimes(1)

    releaseSave()
    const [winningResponse, concurrentResponse] = await Promise.all([winning, concurrent])
    expect(winningResponse.status).toBe(200)
    expect(concurrentResponse.status).toBe(200)
    expect(await concurrentResponse.json()).toEqual({ ok: true, detached: false, revoked: false })
    expect(execute).toHaveBeenCalledTimes(4)
    expect(execute).toHaveBeenCalledWith('select pg_try_advisory_xact_lock(hashtext(?::text)) as locked', ['tillio:operators:tn:org'])
  })

  it('passes the stored operator ID to the create guard callback', async () => {
    const operator = { id: 'ringostat-1', plugin: 'Ringostat', tenantDomain: 'tenant.example.test' }
    resolveAuthorizedOrganizationIdForRequest.mockResolvedValue('selected')
    attachOperator.mockResolvedValue(operator)

    const response = await POST(new Request('https://example.test/api/tillio/operators', {
      method: 'POST',
      body: JSON.stringify({ plugin: 'Ringostat', config: { key: 'fixture-key' } }),
    }))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ ok: true, operator })
    expect(runAfterSuccess).toHaveBeenCalledTimes(1)
    expect(runAfterSuccess).toHaveBeenCalledWith(operator.id)
    expect(attachOperator.mock.calls[0][0].scope).toEqual({ tenantId: 'tn', organizationId: 'selected' })
    expect(runRouteMutationGuards.mock.calls[0][0].auth.organizationId).toBe('selected')
  })

  it('does not expose provider response text when attach fails', async () => {
    const providerMessage = 'provider response from https://internal.example.invalid: token secret-token'
    attachOperator.mockRejectedValue(new TillioApiError(providerMessage, 422, 'raw provider body'))

    const response = await POST(new Request('http://localhost/api/tillio/operators', {
      method: 'POST',
      body: JSON.stringify({ plugin: 'Ringostat', config: { key: 'operator-key' } }),
    }))
    const body = await response.json()

    expect(response.status).toBe(422)
    expect(body).toEqual({
      ok: false,
      code: 'provider_error',
      section: 'operator',
      message: 'Tillio rejected the request.',
    })
    expect(JSON.stringify(body)).not.toContain(providerMessage)
    expect(runAfterSuccess).not.toHaveBeenCalled()
  })

  it('does not expose provider response text when detach fails', async () => {
    const providerMessage = 'provider response from https://internal.example.invalid: token secret-token'
    detachOperator.mockRejectedValue(new TillioRevocationFailedError(false, providerMessage))

    const response = await DELETE(
      new Request('http://localhost/api/tillio/operators/ringostat-1', { method: 'DELETE' }),
      { params: { id: 'ringostat-1' } },
    )
    const body = await response.json()

    expect(response.status).toBe(502)
    expect(body).toEqual({
      ok: false,
      code: 'revocation_failed',
      section: 'operator',
      message: 'The Tillio token could not be revoked.',
      canForce: true,
    })
    expect(JSON.stringify(body)).not.toContain(providerMessage)
  })

  it('reports a changed environment as drift that can only be force-detached', async () => {
    detachOperator.mockRejectedValue(new TillioRevocationFailedError(false, undefined, true))

    const response = await DELETE(
      new Request('http://localhost/api/tillio/operators/ringostat-1', { method: 'DELETE' }),
      { params: { id: 'ringostat-1' } },
    )
    const body = await response.json()

    expect(response.status).toBe(502)
    expect(body).toMatchObject({ ok: false, code: 'environment_drift', section: 'operator', canForce: true })
  })
})

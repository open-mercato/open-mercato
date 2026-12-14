import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { DELETE, POST } from '../api/pricing/overrides/route'

const mockExecute = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => name === 'commandBus' ? { execute: mockExecute } : undefined,
  }),
}))

jest.mock('../lib/requestOrganization', () => ({
  resolveRequestOrganizationId: async () => 'org-1',
}))

jest.mock('../commands/pricing', () => ({
  CREATE_PRICING_OVERRIDE_COMMAND_ID: 'agent_orchestrator.pricing.overrides.create',
  RETIRE_PRICING_OVERRIDE_COMMAND_ID: 'agent_orchestrator.pricing.overrides.retire',
}))

const context = { auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' } }
const url = 'http://localhost/api/agent_orchestrator/pricing/overrides'
const override = {
  provider: 'example',
  model: 'test-model',
  rules: [
    { meter: 'input', usdPerMillion: '2' },
    { meter: 'output', usdPerMillion: '4' },
  ],
}

describe.each(['POST', 'DELETE'])('pricing overrides %s', (method) => {
  function request() {
    return method === 'POST'
      ? POST(new Request(url, { method, body: JSON.stringify(override) }), context)
      : DELETE(new Request(url + '?id=44444444-4444-4444-8444-444444444444', { method }), context)
  }

  it('returns the explicit interceptor status and body', async () => {
    const body = { error: 'Price rejected', code: 'pricing_policy' }
    mockExecute.mockRejectedValueOnce(new CommandInterceptorError('Rejected', { status: 422, body }))

    const response = await request()
    expect(response.status).toBe(422)
    expect(await response.json()).toEqual(body)
  })

  it('preserves CRUD errors', async () => {
    const body = { error: 'Conflict', code: 'version_conflict' }
    mockExecute.mockRejectedValueOnce(new CrudHttpError(409, body))

    const response = await request()
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual(body)
  })

  it.each([
    new CommandInterceptorError('No explicit status'),
    new Error('Unexpected failure'),
  ])('rethrows %s unchanged', async (error) => {
    mockExecute.mockRejectedValueOnce(error)
    await expect(request()).rejects.toBe(error)
  })
})

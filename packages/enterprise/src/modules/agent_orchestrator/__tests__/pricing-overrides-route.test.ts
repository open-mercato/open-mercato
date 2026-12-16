import { beforeEach, describe, expect, it, jest } from '@jest/globals'
import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { DELETE, POST } from '../api/pricing/overrides/route'

const overrideId = '33333333-3333-4333-8333-333333333333'
const executeMock = jest.fn(async () => ({ result: { id: overrideId } }))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: () => ({ execute: executeMock }) }),
}))

jest.mock('../lib/requestOrganization', () => ({
  resolveRequestOrganizationId: async () => '22222222-2222-4222-8222-222222222222',
}))

const writeAccessMock = jest.fn(async () => true)

jest.mock('../commands/pricing', () => ({
  CREATE_PRICING_OVERRIDE_COMMAND_ID: 'agent_orchestrator.pricing.override.create',
  RETIRE_PRICING_OVERRIDE_COMMAND_ID: 'agent_orchestrator.pricing.override.retire',
  hasPricingOverrideWriteAccess: () => writeAccessMock(),
}))

const auth = {
  sub: '44444444-4444-4444-8444-444444444444',
  tenantId: '11111111-1111-4111-8111-111111111111',
  orgId: '22222222-2222-4222-8222-222222222222',
}

const handlers = [
  {
    method: 'POST',
    invoke: () => POST(new Request('https://merchant.example/api/agent_orchestrator/pricing/overrides', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'openai',
        model: 'gpt-test',
        rules: [
          { meter: 'input', usdPerMillion: '1.00' },
          { meter: 'output', usdPerMillion: '2.00' },
        ],
      }),
    }), { auth }),
  },
  {
    method: 'DELETE',
    invoke: () => DELETE(new Request(`https://merchant.example/api/agent_orchestrator/pricing/overrides?id=${overrideId}`, {
      method: 'DELETE',
    }), { auth }),
  },
]

beforeEach(() => {
  executeMock.mockReset()
  writeAccessMock.mockReset()
  writeAccessMock.mockResolvedValue(true)
})

describe.each(handlers)('$method pricing override authority', ({ invoke }) => {
  it('answers 403 without tenant-wide pricing.manage and never runs the command', async () => {
    writeAccessMock.mockResolvedValueOnce(false)

    const response = await invoke()

    expect(response.status).toBe(403)
    expect(executeMock).not.toHaveBeenCalled()
  })
})

describe.each(handlers)('$method pricing override error mapping', ({ invoke }) => {
  it('preserves an interceptor rejection status and body', async () => {
    const body = { error: 'Price policy refused the operation', code: 'pricing_policy' }
    executeMock.mockRejectedValueOnce(new CommandInterceptorError('Blocked', { status: 422, body }))

    const response = await invoke()

    expect(response.status).toBe(422)
    expect(await response.json()).toEqual(body)
    expect(executeMock).toHaveBeenCalledTimes(1)
  })

  it('preserves the existing CRUD error response', async () => {
    const body = { error: 'Override changed' }
    executeMock.mockRejectedValueOnce(new CrudHttpError(409, body))

    const response = await invoke()

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual(body)
  })

  it('propagates an interceptor error without a transport status', async () => {
    const error = new CommandInterceptorError('Unclassified refusal')
    executeMock.mockRejectedValueOnce(error)

    await expect(invoke()).rejects.toBe(error)
  })

  it('propagates unrelated command errors unchanged', async () => {
    const error = new Error('Unexpected failure')
    executeMock.mockRejectedValueOnce(error)

    await expect(invoke()).rejects.toBe(error)
  })
})

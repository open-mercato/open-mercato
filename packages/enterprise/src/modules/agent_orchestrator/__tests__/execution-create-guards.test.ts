import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { POST as run } from '../api/agents/[id]/run/route'
import { POST as runWithToken } from '../api/agent-api/agents/[id]/run/route'
import { POST as rerun } from '../api/runs/[id]/rerun/route'
import { POST as startExecution } from '../api/processes/[id]/executions/route'

jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: 'user', tenantId: 'tenant', orgId: 'org' }),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({ selectedId: 'org', filterIds: ['org'] }),
}))
jest.mock('../lib/identity/agentTokenService', () => ({
  verifyAgentToken: async () => ({
    claims: { sub: 'agent-user', tenantId: 'tenant', organizationId: 'org' },
    scopes: ['agent_orchestrator.agents.run'],
  }),
}))
jest.mock('../lib/guardrails/publicEndpointRateLimit', () => ({ enforcePublicEndpointRateLimit: async () => null }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async () => ({ agentId: 'test.agent', input: {} }),
}))

const agentId = 'test.agent'
const sourceRunId = '11111111-1111-4111-8111-111111111111'
const processId = '22222222-2222-4222-8222-222222222222'
const runKind = 'agent_orchestrator.agent_run'
const executionKind = 'agent_orchestrator.process_execution'

describe('registry and legacy operations for new executions', () => {
  const previousFlag = process.env.OM_AGENT_API_ENABLED
  beforeAll(() => { process.env.OM_AGENT_API_ENABLED = 'true' })
  afterEach(() => registerMutationGuards([]))
  afterAll(() => {
    if (previousFlag === undefined) delete process.env.OM_AGENT_API_ENABLED
    else process.env.OM_AGENT_API_ENABLED = previousFlag
  })

  it.each([
    ['staff agent run', run, agentId, runKind, agentId, 200],
    ['agent token run', runWithToken, agentId, runKind, agentId, 200],
    ['rerun', rerun, sourceRunId, runKind, agentId, 200],
    ['process execution', startExecution, processId, executionKind, processId, 202],
  ] as const)('%s matches create guards and preserves legacy callbacks', async (_name, post, id, resourceKind, resourceId, status) => {
    const allowed = { ok: true, shouldRunAfterSuccess: true }
    const validate = jest.fn().mockResolvedValue(allowed)
    const afterSuccess = jest.fn().mockResolvedValue(undefined)
    registerMutationGuards([{ moduleId: 'test', guards: [{
      id: 'test.execution-create', targetEntity: resourceKind, operations: ['create'], validate, afterSuccess,
    }] }])
    const validateMutation = jest.fn().mockResolvedValue(allowed)
    const afterMutationSuccess = jest.fn().mockResolvedValue(undefined)
    const mutate = jest.fn().mockResolvedValue({ result: { executionId: 'new-execution' } })
    const em = {
      fork: () => em,
      findOne: async () => ({ triggers: [{ kind: 'manual', requireFeatures: [] }] }),
    }
    const services: Record<string, unknown> = {
      em,
      agentRuntime: { run: mutate },
      commandBus: { execute: mutate },
      crudMutationGuardService: { validateMutation, afterMutationSuccess },
    }
    ;(createRequestContainer as jest.Mock).mockResolvedValue({ resolve: (name: string) => services[name] })

    const request = new Request('http://localhost', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer fixture' },
      body: JSON.stringify({ input: {} }),
    })
    const response = await post(request, { params: Promise.resolve({ id }) })

    expect(response.status).toBe(status)
    const registryContext = expect.objectContaining({ operation: 'create', resourceKind, resourceId })
    const legacyContext = expect.objectContaining({ operation: 'custom', resourceKind, resourceId })
    expect(validate).toHaveBeenCalledWith(registryContext)
    expect(validateMutation).toHaveBeenCalledWith(legacyContext)
    expect(afterSuccess).toHaveBeenCalledWith(registryContext)
    expect(afterMutationSuccess).toHaveBeenCalledWith(legacyContext)
    expect(validate.mock.invocationCallOrder[0]).toBeLessThan(mutate.mock.invocationCallOrder[0])
    expect(afterSuccess.mock.invocationCallOrder[0]).toBeGreaterThan(mutate.mock.invocationCallOrder[0])
  })
})

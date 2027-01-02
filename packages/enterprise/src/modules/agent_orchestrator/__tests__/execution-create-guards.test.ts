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
  findOneWithDecryption: async () => ({
    id: '11111111-1111-4111-8111-111111111111',
    agentId: 'test.agent',
    input: {},
    invokerKind: 'user',
    invokerUserId: 'user',
  }),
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
    const response = await post(request, {
      params: Promise.resolve({ id }),
      auth: { sub: 'user', tenantId: 'tenant', orgId: 'org' },
    } as never)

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

  function prepareGuardedExecution(resourceKind: string, modifiedPayload: Record<string, unknown>) {
    const validate = jest.fn().mockResolvedValue({ ok: true, modifiedPayload, shouldRunAfterSuccess: true })
    const afterSuccess = jest.fn().mockResolvedValue(undefined)
    registerMutationGuards([{ moduleId: 'test', guards: [{
      id: 'test.execution-transform', targetEntity: resourceKind, operations: ['create'], validate, afterSuccess,
    }] }])
    const mutate = jest.fn().mockResolvedValue({ result: { executionId: 'new-execution' } })
    const em = {
      fork: () => em,
      findOne: async () => ({ triggers: [{ kind: 'manual', requireFeatures: [] }] }),
    }
    const services: Record<string, unknown> = {
      em,
      agentRuntime: { run: mutate },
      commandBus: { execute: mutate },
    }
    ;(createRequestContainer as jest.Mock).mockResolvedValue({ resolve: (name: string) => services[name] })
    return { validate, mutate, afterSuccess }
  }

  function executionRequest(body: Record<string, unknown>) {
    return new Request('http://localhost', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer fixture' },
      body: JSON.stringify(body),
    })
  }

  it.each([
    ['staff agent run', run, agentId, 'user'],
    ['agent token run', runWithToken, agentId, 'agent-user'],
    ['rerun', rerun, sourceRunId, 'user'],
  ] as const)('%s applies validated guard input and settings in the authenticated scope', async (_name, post, id, userId) => {
    const guardedInput = { text: 'redacted' }
    const guardedSettings = { maxOutputTokens: 32 }
    const { validate, mutate } = prepareGuardedExecution(runKind, {
      input: guardedInput,
      callSettings: guardedSettings,
      tenantId: 'foreign-tenant',
      organizationId: 'foreign-org',
      userId: 'foreign-user',
      agentId: 'foreign.agent',
    })
    const response = await post(executionRequest({
      input: { text: 'original' },
      callSettings: { maxOutputTokens: 512 },
    }), {
      params: Promise.resolve({ id }),
      auth: { sub: 'user', tenantId: 'tenant', orgId: 'org' },
    } as never)

    expect(response.status).toBe(200)
    expect(validate).toHaveBeenCalledWith(expect.objectContaining({
      mutationPayload: {
        input: post === rerun ? {} : { text: 'original' },
        callSettings: { maxOutputTokens: 512 },
      },
    }))
    expect(mutate).toHaveBeenCalledWith(agentId, guardedInput, expect.objectContaining({
      tenantId: 'tenant', organizationId: 'org', userId, callSettings: guardedSettings,
    }))
  })

  it.each([
    ['staff agent run', run, agentId],
    ['agent token run', runWithToken, agentId],
    ['rerun', rerun, sourceRunId],
  ] as const)('%s rejects invalid transformed settings before execution', async (_name, post, id) => {
    const { mutate, afterSuccess } = prepareGuardedExecution(runKind, { callSettings: { temperature: 99 } })
    const response = await post(executionRequest({ input: {} }), {
      params: Promise.resolve({ id }),
      auth: { sub: 'user', tenantId: 'tenant', orgId: 'org' },
    } as never)

    expect(response.status).toBe(422)
    expect(mutate).not.toHaveBeenCalled()
    expect(afterSuccess).not.toHaveBeenCalled()
  })

  it('applies transformed process input and source metadata without changing identity or scope', async () => {
    const sourceEntityId = '33333333-3333-4333-8333-333333333333'
    const { validate, mutate } = prepareGuardedExecution(executionKind, {
      input: { text: 'redacted' },
      idempotencyKey: 'guarded-key',
      sourceEntityType: 'customers.person',
      sourceEntityId,
      tenantId: 'foreign-tenant',
      organizationId: 'foreign-org',
      processDefinitionId: 'foreign-process',
      triggeredBy: { kind: 'system' },
    })
    const response = await startExecution(executionRequest({ input: { text: 'original' } }), {
      params: Promise.resolve({ id: processId }),
    })

    expect(response.status).toBe(202)
    expect(validate).toHaveBeenCalledWith(expect.objectContaining({
      mutationPayload: { input: { text: 'original' } },
    }))
    expect(mutate).toHaveBeenCalledWith('agent_orchestrator.processes.startExecution', expect.objectContaining({
      input: {
        tenantId: 'tenant',
        organizationId: 'org',
        processDefinitionId: processId,
        input: { text: 'redacted' },
        idempotencyKey: 'guarded-key',
        sourceEntityType: 'customers.person',
        sourceEntityId,
        triggeredBy: { kind: 'manual', ref: 'user' },
      },
    }))
  })

  it.each([
    { input: [] },
    { sourceEntityId: 'invalid-uuid' },
  ])('rejects invalid transformed process data before execution %#', async (modifiedPayload) => {
    const { mutate, afterSuccess } = prepareGuardedExecution(executionKind, modifiedPayload)
    const response = await startExecution(executionRequest({ input: {} }), {
      params: Promise.resolve({ id: processId }),
    })

    expect(response.status).toBe(400)
    expect(mutate).not.toHaveBeenCalled()
    expect(afterSuccess).not.toHaveBeenCalled()
  })
})

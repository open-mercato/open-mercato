/** @jest-environment node */
import { z } from 'zod'
import { createContainer, asValue } from 'awilix'
import { defineAiAgent } from '../ai-agent-definition'
import { getAgent } from '../agent-registry'
import { checkAgentPolicy } from '../agent-policy'
import { runAiAgentObject } from '../agent-runtime'
import { llmProviderRegistry } from '../llm-registry'
import { AiAgentRuntimeOverrideRepository } from '../../data/repositories/AiAgentRuntimeOverrideRepository'
import { AiAgentPromptOverrideRepository } from '../../data/repositories/AiAgentPromptOverrideRepository'
import { AiTenantModelAllowlistRepository } from '../../data/repositories/AiTenantModelAllowlistRepository'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'

const OUTPUT_SCHEMA = z.object({
  summary: z.string(),
})

function makeAuthContext(features: string[] = ['agent_orchestrator.agents.run']) {
  return {
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    userId: USER_ID,
    features,
    isSuperAdmin: false,
  }
}

describe('per-call agentDefinition seam in runAiAgentObject / checkAgentPolicy', () => {
  const originalOpenAiKey = process.env.OPENAI_API_KEY
  const originalAnthropicKey = process.env.ANTHROPIC_API_KEY

  beforeEach(() => {
    jest.restoreAllMocks()
    process.env.OPENAI_API_KEY = 'sk-test-openai'
    process.env.ANTHROPIC_API_KEY = 'sk-test-anthropic'
  })

  afterEach(() => {
    if (originalOpenAiKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = originalOpenAiKey
    if (originalAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = originalAnthropicKey
  })

  it('authorizes unregistered per-call agentDefinition in checkAgentPolicy without touching global agentsById', () => {
    const def = defineAiAgent({
      id: 'custom.ephemeral_policy_test',
      moduleId: 'agent_orchestrator',
      label: 'Ephemeral',
      description: 'Test',
      systemPrompt: 'Prompt',
      allowedTools: [],
      executionMode: 'object',
      readOnly: true,
      mutationPolicy: 'read-only',
      requiredFeatures: ['agent_orchestrator.agents.run'],
      output: { schemaName: 'custom_ephemeral_policy_test', schema: OUTPUT_SCHEMA },
    })

    expect(getAgent(def.id)).toBeUndefined()

    const denied = checkAgentPolicy({
      agentId: def.id,
      agentDefinition: def,
      authContext: { userFeatures: [], isSuperAdmin: false },
      requestedExecutionMode: 'object',
    })
    expect(denied.ok).toBe(false)
    if (!denied.ok) expect(denied.code).toBe('agent_features_denied')

    const allowed = checkAgentPolicy({
      agentId: def.id,
      agentDefinition: def,
      authContext: { userFeatures: ['agent_orchestrator.agents.run'], isSuperAdmin: false },
      requestedExecutionMode: 'object',
    })
    expect(allowed.ok).toBe(true)
    expect(getAgent(def.id)).toBeUndefined()
  })

  it('skips per-agent runtime & prompt overrides while enforcing 3-state tenant-wide default model precedence', async () => {
    const getExactSpy = jest.spyOn(AiAgentRuntimeOverrideRepository.prototype, 'getExact').mockResolvedValue({
      providerId: 'anthropic',
      modelId: 'claude-3-5-haiku-latest',
      baseUrl: 'https://per-agent-should-be-ignored.example.com',
    } as never)
    const getDefaultSpy = jest.spyOn(AiAgentRuntimeOverrideRepository.prototype, 'getDefault').mockResolvedValue({
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      baseUrl: null,
    } as never)
    const promptOverrideSpy = jest.spyOn(AiAgentPromptOverrideRepository.prototype, 'getLatest').mockResolvedValue({
      id: 'prompt-override-1',
      version: 1,
      sections: { prepend: 'SHOULD NOT APPEAR' },
    } as never)
    jest.spyOn(AiTenantModelAllowlistRepository.prototype, 'getSnapshot').mockResolvedValue(null)

    const fakeEm = { findOne: jest.fn(async () => null) }
    const container = createContainer()
    container.register({ em: asValue(fakeEm) })

    const runWithDef = async (overrides: Partial<Parameters<typeof defineAiAgent>[0]>) => {
      let resolvedProvider: string | null = null
      let resolvedModelId: string | null = null
      let resolvedSystemPrompt = ''
      const def = defineAiAgent({
        id: 'custom.model_precedence',
        moduleId: 'agent_orchestrator',
        label: 'Precedence Test',
        description: 'Tests model fallback',
        systemPrompt: 'BASE UI INSTRUCTIONS',
        allowedTools: [],
        executionMode: 'object',
        readOnly: true,
        mutationPolicy: 'read-only',
        requiredFeatures: ['agent_orchestrator.agents.run'],
        output: { schemaName: 'custom_model_precedence', schema: OUTPUT_SCHEMA },
        ...overrides,
      })

      const result = await runAiAgentObject({
        agentId: def.id,
        agentDefinition: def,
        input: 'hello',
        authContext: makeAuthContext(),
        container,
        trace: { persist: false },
        observe: {
          onPromptResolved(ev) {
            resolvedProvider = ev.provider ?? null
            resolvedModelId = ev.modelId ?? null
            resolvedSystemPrompt = ev.systemPrompt
          },
        },
        generateObject: async () =>
          ({
            object: { summary: 'ok' },
            finishReason: 'stop',
            usage: { inputTokens: 1, outputTokens: 1 },
          }) as never,
      })
      return { result, resolvedProvider, resolvedModelId, resolvedSystemPrompt }
    }

    // State (a): both defaultProvider and defaultModel unset -> inherits tenant-wide default (openai / gpt-4o-mini)
    const stateA = await runWithDef({})
    expect(stateA.resolvedProvider).toBe('openai')
    expect(stateA.resolvedModelId).toBe('gpt-4o-mini')
    expect(stateA.resolvedSystemPrompt).toContain('BASE UI INSTRUCTIONS')
    expect(stateA.resolvedSystemPrompt).not.toContain('SHOULD NOT APPEAR')
    expect(getExactSpy).not.toHaveBeenCalled()
    expect(promptOverrideSpy).not.toHaveBeenCalled()
    expect(getDefaultSpy).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      agentId: null,
    })

    // State (b): defaultProvider set, defaultModel unset -> uses provider's own default model (anthropic)
    const anthropicDefaultModel = llmProviderRegistry.get('anthropic')?.defaultModel
    const stateB = await runWithDef({ defaultProvider: 'anthropic' })
    expect(stateB.resolvedProvider).toBe('anthropic')
    expect(stateB.resolvedModelId).toBe(anthropicDefaultModel)

    // State (c): both defaultProvider and defaultModel set -> definition's pair wins over tenant-wide default
    const stateC = await runWithDef({ defaultProvider: 'anthropic', defaultModel: 'claude-sonnet-4-5-20250929' })
    expect(stateC.resolvedProvider).toBe('anthropic')
    expect(stateC.resolvedModelId).toBe('claude-sonnet-4-5-20250929')

    // Allowlist enforcement: disallowed definition defaultProvider/defaultModel is still clipped
    jest.spyOn(AiTenantModelAllowlistRepository.prototype, 'getSnapshot').mockResolvedValueOnce({
      allowedProviders: ['openai'],
      allowedModelsByProvider: { openai: ['gpt-4o-mini'] },
    })
    const stateAllowlistClipped = await runWithDef({
      defaultProvider: 'anthropic',
      defaultModel: 'claude-sonnet-4-5-20250929',
    })
    expect(stateAllowlistClipped.resolvedProvider).toBe('openai')
    expect(stateAllowlistClipped.resolvedModelId).toBe('gpt-4o-mini')

    // Never registered into process-global agentsById
    expect(getAgent('custom.model_precedence')).toBeUndefined()
  })
})

/** @jest-environment node */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MockLanguageModelV4 } from 'ai/test'

let currentModel: MockLanguageModelV4
const createdModels: Array<{ providerId: string; modelId: string }> = []

jest.mock('@open-mercato/shared/lib/ai/llm-provider-registry', () => ({
  llmProviderRegistry: {
    register: jest.fn(),
    get: (providerId: string) => ({
      id: providerId,
      defaultModel: 'gemini-3-flash-preview',
      resolveApiKey: () => 'test-api-key',
      createModel: ({ modelId }: { modelId: string }) => {
        createdModels.push({ providerId, modelId })
        return currentModel
      },
      isConfigured: () => true,
    }),
    resolveFirstConfigured: () => ({
      id: 'google',
      defaultModel: 'gemini-3-flash-preview',
      resolveApiKey: () => 'test-api-key',
      createModel: ({ modelId }: { modelId: string }) => {
        createdModels.push({ providerId: 'google', modelId })
        return currentModel
      },
      isConfigured: () => true,
    }),
  },
}))

import {
  resetAgentRegistryForTests,
  seedAgentRegistryForTests,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-registry'
import { runAiAgentObject } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-runtime'
import { toolRegistry } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-registry'
import { loadFileAgentDir } from '../lib/sdk/defineFileAgent'
import { applyFileAgentGovernance } from '../lib/sdk/fileAgentGovernance'
import { buildFileAgentAiDefinition } from '../lib/sdk/fileAgentNative'

function buildObjectModel(modelId: string): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    provider: 'google',
    modelId,
    doGenerate: async () => ({
      content: [{ type: 'text', text: JSON.stringify({ kind: 'research', data: { summary: 'ok' } }) }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 5, text: 5, reasoning: undefined },
      },
      warnings: [],
    }),
  })
}

const baseAuth = {
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  userId: 'user-1',
  features: ['*'],
  isSuperAdmin: true,
}

describe('file-agent modelSettings end-to-end provider boundary', () => {
  const createdDirs: string[] = []

  beforeEach(() => {
    createdModels.length = 0
    resetAgentRegistryForTests()
    toolRegistry.clear()
  })

  afterAll(() => {
    resetAgentRegistryForTests()
    toolRegistry.clear()
    for (const dir of createdDirs) fs.rmSync(dir, { recursive: true, force: true })
  })

  it('flows AGENT.md modelSettings + GOVERNANCE.json overrides through runAiAgentObject to the provider with Gemini capability clamping and callSettings precedence', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-agent-e2e-'))
    createdDirs.push(dir)

    fs.writeFileSync(
      path.join(dir, 'AGENT.md'),
      [
        '---',
        'id: support.ticket_triage',
        'label: Ticket triage',
        'description: Classify an incoming support ticket.',
        'provider: google',
        'model: gemini-3.1-pro-preview',
        'modelSettings:',
        '  temperature: 0.4',
        '  maxOutputTokens: 2048',
        '  reasoningEffort: none # clamped to low on gemini-3.1-pro-preview',
        '  stopSequences: ["Ticket #123", "END"] # preserve # inside quoted stop sequence',
        '---',
        'Triage the ticket.',
      ].join('\n'),
      'utf8',
    )

    fs.writeFileSync(
      path.join(dir, 'OUTCOME.md'),
      [
        '---',
        'kind: research',
        '---',
        '```json',
        JSON.stringify({
          type: 'object',
          required: ['summary'],
          properties: { summary: { type: 'string', minLength: 1 } },
        }),
        '```',
      ].join('\n'),
      'utf8',
    )

    const loaded = loadFileAgentDir(dir)
    expect(loaded).not.toBeNull()

    // GOVERNANCE.json overrides temperature key-by-key while preserving AGENT.md maxOutputTokens, reasoningEffort, and stopSequences.
    applyFileAgentGovernance(loaded!.entry, { modelSettings: { temperature: 0.1 } }, { hasSkills: false })

    const aiDefinition = buildFileAgentAiDefinition(loaded!.entry, [], 'support')
    seedAgentRegistryForTests([aiDefinition])

    // 1. Default invocation uses merged AGENT.md + GOVERNANCE.json modelSettings with Gemini 3.1 Pro capability clamping (`none` -> `low`).
    currentModel = buildObjectModel('gemini-3.1-pro-preview')
    await runAiAgentObject({
      agentId: aiDefinition.id,
      input: 'Classify ticket #123',
      authContext: baseAuth,
      trace: { persist: false },
    })

    expect(createdModels).toEqual([{ providerId: 'google', modelId: 'gemini-3.1-pro-preview' }])
    expect(currentModel.doGenerateCalls).toHaveLength(1)
    const defaultCall = currentModel.doGenerateCalls[0] as unknown as Record<string, unknown>
    expect(defaultCall.temperature).toBe(0.1)
    expect(defaultCall.maxOutputTokens).toBe(2048)
    expect(defaultCall.stopSequences).toEqual(['Ticket #123', 'END'])
    expect(defaultCall.providerOptions).toEqual({
      google: { thinkingConfig: { thinkingLevel: 'low' } },
    })
    expect('reasoningEffort' in defaultCall).toBe(false)

    // 2. Call-time callSettings override both AGENT.md and GOVERNANCE.json key by key.
    currentModel = buildObjectModel('gemini-3.1-pro-preview')
    await runAiAgentObject({
      agentId: aiDefinition.id,
      input: 'Deeply classify ticket #123',
      authContext: baseAuth,
      callSettings: { maxOutputTokens: 1024, reasoningEffort: 'high' },
      trace: { persist: false },
    })

    expect(currentModel.doGenerateCalls).toHaveLength(1)
    const overrideCall = currentModel.doGenerateCalls[0] as unknown as Record<string, unknown>
    expect(overrideCall.temperature).toBe(0.1)
    expect(overrideCall.maxOutputTokens).toBe(1024)
    expect(overrideCall.stopSequences).toEqual(['Ticket #123', 'END'])
    expect(overrideCall.providerOptions).toEqual({
      google: { thinkingConfig: { thinkingLevel: 'high' } },
    })
    expect('reasoningEffort' in overrideCall).toBe(false)
  })
})

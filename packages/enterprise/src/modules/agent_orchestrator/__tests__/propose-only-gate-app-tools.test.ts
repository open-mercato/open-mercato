// Regression test for contract C8 with real app-module `defineAiTool` entries:
// when a Node-safe, read-only app-module tool (`agent_examples.get_support_policy`)
// is registered in `toolRegistry`, a file-defined agent referencing it passes the
// C8 propose-only gate in `defineAgent.ts`, while a file agent referencing a
// missing/skipped app-module tool is still rejected fail-closed (`unknown`).

import { captureLogs } from './support/captureLogs'
import { toolRegistry } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-registry'
import { aiTools as agentExampleTools } from '../../../../../../apps/mercato/src/modules/agent_examples/ai-tools'

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-loader', () => {
  const actual = jest.requireActual('@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-loader')
  return {
    ...actual,
    loadAllModuleTools: async () => {
      actual.registerGeneratedAiToolEntries([
        { moduleId: 'agent_examples', tools: agentExampleTools },
      ])
    },
  }
})

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-registry', () => ({
  loadAgentRegistry: () => Promise.reject(new Error('skip aggregator in test')),
  registerRuntimeAiAgents: jest.fn(async (definitions: Array<{ id: string }>) =>
    definitions.map((definition) => definition.id),
  ),
}))

const readOnlySchema = {
  type: 'object',
  required: ['summary'],
  properties: { summary: { type: 'string', minLength: 1 } },
} as const

jest.mock('../generated/file-agents.generated', () => ({
  fileAgentDescriptors: [
    {
      id: 'gate.app_read_only_agent',
      moduleId: 'agent_examples',
      label: 'App read-only',
      description: 'references a real read-only app-module defineAiTool',
      instructions: 'x',
      resultKind: 'research',
      outcomeSchema: readOnlySchema,
      tools: ['agent_examples.get_support_policy'],
      skills: [],
      subAgents: [],
      openCodeAgentName: 'gate_app_read_only_agent',
    },
    {
      id: 'gate.app_missing_tool_agent',
      moduleId: 'agent_examples',
      label: 'App missing tool',
      description: 'references an app-module tool that was skipped or missing',
      instructions: 'x',
      resultKind: 'research',
      outcomeSchema: readOnlySchema,
      tools: ['broken_app.skipped_tool'],
      skills: [],
      subAgents: [],
      openCodeAgentName: 'gate_app_missing_tool_agent',
    },
  ],
}))

import { ensureAgentsLoaded, getAgentEntry } from '../lib/sdk/defineAgent'

describe('propose-only generation gate (C8) for app-module tools', () => {
  beforeEach(() => {
    toolRegistry.clear()
  })

  afterAll(() => {
    toolRegistry.clear()
  })

  it('registers a file agent referencing a real read-only app-module tool and rejects unknown ones', async () => {
    const logs = captureLogs()
    await ensureAgentsLoaded()

    expect(toolRegistry.getTool('agent_examples.get_support_policy')?.isMutation).toBe(false)
    expect(getAgentEntry('gate.app_read_only_agent')).toBeDefined()
    expect(getAgentEntry('gate.app_missing_tool_agent')).toBeUndefined()
    expect(logs.at('warn').map((record) => record.fields)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          agentId: 'gate.app_missing_tool_agent',
          verdict: 'unknown',
          toolId: 'broken_app.skipped_tool',
        }),
      ]),
    )
    logs.restore()
  })
})

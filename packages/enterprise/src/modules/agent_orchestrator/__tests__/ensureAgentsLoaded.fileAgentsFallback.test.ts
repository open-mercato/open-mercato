/**
 * A native file agent whose read-only definition the ai-assistant registry did
 * not accept — another module already owns the id, or the registry is broken —
 * must NOT remain registered: `runAiAgentObject` would either fail or execute
 * that other agent's definition. The loader evicts it cleanly.
 */
jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-registry', () => ({
  loadAgentRegistry: jest.fn(async () => {}),
  registerRuntimeAiAgents: jest.fn(async () => []),
}))
jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-loader', () => ({
  loadAllModuleTools: jest.fn(async () => {}),
}))
jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-registry', () => ({
  getToolRegistry: () => ({ getTool: () => undefined }),
}))
// Recompiling the outcome schema is exercised elsewhere; stub it here.
jest.mock('../lib/sdk/outcomeSchema', () => ({
  compileOutcome: () => ({ resultSchema: { _stub: true } }),
}))
const registerAgentSkills = jest.fn()
jest.mock('../lib/runtime/fileAgentSkills', () => ({
  registerAgentSkills: (...args: unknown[]) => registerAgentSkills(...args),
}))
// The committed manifest, replaced with a single file-agent descriptor (no tools).
jest.mock('../generated/file-agents.generated', () => ({
  fileAgentDescriptors: [
    {
      id: 'demo.colliding_file_agent',
      moduleId: 'agent_examples',
      resultKind: 'research',
      outcomeSchema: { type: 'object', properties: {} },
      tools: [],
      skills: [],
      subAgents: [],
      label: 'Demo Colliding File Agent',
      description: 'A file-defined agent whose id collides in the AI registry.',
      instructions: 'Be helpful.',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      maxSteps: null,
      skillsContent: [],
      subAgentDescriptors: [],
    },
  ],
}))

import { ensureAgentsLoaded, getAgentEntry } from '../lib/sdk/defineAgent'

test('a file agent whose native definition was rejected is evicted fail-closed', async () => {
  await ensureAgentsLoaded()

  const entry = getAgentEntry('demo.colliding_file_agent')
  expect(entry).toBeUndefined()
  expect(registerAgentSkills).toHaveBeenCalledWith('demo.colliding_file_agent', [])
})

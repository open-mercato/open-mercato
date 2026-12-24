/**
 * When the ai-assistant registry does not accept a native file agent, the
 * loader evicts it cleanly (including its skills and rubrics), never leaving
 * a colliding or unaccepted file agent registered.
 */
process.env.OM_AGENT_TOOL_ACL_MODE = 'intersect'

const registerAgentSkills = jest.fn()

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
jest.mock('../lib/runtime/fileAgentSkills', () => ({
  registerAgentSkills: (...args: unknown[]) => registerAgentSkills(...args),
  listAgentSkillIds: jest.fn(() => []),
}))

function descriptor(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    moduleId: 'agent_examples',
    resultKind: 'research',
    outcomeSchema: { type: 'object', properties: { note: { type: 'string' } } },
    tools: [],
    skills: [],
    subAgents: [],
    label: id,
    description: 'A file agent.',
    instructions: 'Be helpful.',
    skillsContent: [],
    ...overrides,
  }
}

jest.mock('../generated/file-agents.generated', () => ({
  fileAgentDescriptors: [
    descriptor('fallback.untrusted', { governance: { untrustedInputs: [{ label: 'body', path: 'body' }] } }),
    descriptor('fallback.integrity_only', {
      governance: {
        integrity: [
          {
            id: 'needs-note',
            kind: 'abstain_or_review',
            needsReview: { when: [{ signal: 'output_empty', path: 'data.note' }] },
          },
        ],
      },
    }),
    descriptor('fallback.env_intersect', {
      governance: { principal: { roleFeatures: ['customers.deals.view'] } },
    }),
    descriptor('fallback.plain'),
  ],
}))

import { ensureAgentsLoaded, getAgentEntry, listAgentEntries } from '../lib/sdk/defineAgent'

beforeAll(async () => {
  await ensureAgentsLoaded()
})

test('governed and plain file agents rejected by the AI registry are evicted fail-closed', () => {
  for (const id of ['fallback.untrusted', 'fallback.integrity_only', 'fallback.env_intersect', 'fallback.plain']) {
    expect(getAgentEntry(id)).toBeUndefined()
    expect(listAgentEntries().map((entry) => entry.id)).not.toContain(id)
  }
})

test('evicted file agents leave no registered skills behind', () => {
  for (const id of ['fallback.untrusted', 'fallback.integrity_only', 'fallback.env_intersect', 'fallback.plain']) {
    expect(registerAgentSkills).toHaveBeenCalledWith(id, [])
  }
})

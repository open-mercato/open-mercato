/**
 * C-9: a file agent's `rubrics/<key>.json` (emitted as `evalRubrics`) reaches the
 * rubric library exactly as `defineAgent({ evalRubrics })` does, and an invalid
 * rubric keeps the agent from registering.
 */
const NOT_REGISTERED_NATIVELY = 'rubrics.dropped'

const registerRuntimeAiAgents = jest.fn(async (definitions: Array<{ id: string }>) =>
  definitions.map((definition) => definition.id).filter((id) => id !== NOT_REGISTERED_NATIVELY),
)

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-registry', () => ({
  loadAgentRegistry: jest.fn(async () => {}),
  registerRuntimeAiAgents: (definitions: Array<{ id: string }>) => registerRuntimeAiAgents(definitions),
}))
jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-loader', () => ({
  loadAllModuleTools: jest.fn(async () => {}),
}))
jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-registry', () => ({
  getToolRegistry: () => ({ getTool: () => ({ isMutation: false }) }),
}))
jest.mock('../lib/runtime/fileAgentSkills', () => ({
  registerAgentSkills: jest.fn(),
  listAgentSkillIds: jest.fn(() => []),
}))

const houseStyle = {
  promptTemplate: 'Judge whether the summary follows the house style.',
  scoring: { kind: 'binary', passDescription: 'Follows it.', failDescription: 'Breaks it.' },
}

function descriptor(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    moduleId: 'agent_examples',
    resultKind: 'research',
    outcomeSchema: { type: 'object', properties: { summary: { type: 'string' } } },
    tools: ['customers.get_deal'],
    skills: [],
    subAgents: [],
    label: id,
    description: 'A file agent with its own rubrics.',
    instructions: 'Summarise the deal.',
    skillsContent: [],
    ...overrides,
  }
}

jest.mock('../generated/file-agents.generated', () => ({
  fileAgentDescriptors: [
    descriptor('rubrics.own', { evalRubrics: { house_style: houseStyle } }),
    descriptor('rubrics.shadow', {
      evalRubrics: {
        groundedness: { ...houseStyle, promptTemplate: 'Agent-specific groundedness.' },
      },
    }),
    descriptor('rubrics.invalid', { evalRubrics: { broken: { promptTemplate: '', scoring: houseStyle.scoring } } }),
    descriptor('rubrics.none'),
    descriptor('rubrics.dropped', {
      evalRubrics: { dropped_style: houseStyle },
      governance: { modelSettings: { temperature: 0 } },
    }),
    descriptor('rubrics.parent', {
      subAgents: ['rubrics.child'],
      subAgentDescriptors: [descriptor('rubrics.child', { moduleId: '', evalRubrics: { child_style: houseStyle } })],
    }),
  ],
}))

import { ensureAgentsLoaded, getAgentEntry } from '../lib/sdk/defineAgent'
import { isKnownRubricRef, listRubrics, resolveRubricRef } from '../lib/eval/rubrics'

beforeAll(async () => {
  await ensureAgentsLoaded()
})

test('a file agent rubric resolves through the library and is listed first', () => {
  const resolved = resolveRubricRef('rubrics.own', 'house_style')
  expect(resolved?.source).toBe('agent')
  expect(resolved?.rubric.promptTemplate).toBe(houseStyle.promptTemplate)
  expect(resolved?.rubric.samples).toBe(1)
  expect(getAgentEntry('rubrics.own')?.evalRubrics?.house_style.promptTemplate).toBe(houseStyle.promptTemplate)
  expect(listRubrics('rubrics.own')[0]).toEqual(expect.objectContaining({ key: 'house_style', source: 'agent' }))
  expect(isKnownRubricRef('*', 'house_style')).toBe(true)
})

test('a file agent rubric shadows the built-in of the same key for that agent only', () => {
  expect(resolveRubricRef('rubrics.shadow', 'groundedness')?.rubric.promptTemplate).toBe('Agent-specific groundedness.')
  expect(resolveRubricRef('rubrics.own', 'groundedness')?.source).toBe('builtin')
})

test('an agent with an invalid rubric is not registered and adds nothing to the library', () => {
  expect(getAgentEntry('rubrics.invalid')).toBeUndefined()
  expect(resolveRubricRef('rubrics.invalid', 'broken')).toBeNull()
})

test('an agent without rubrics only sees the built-ins', () => {
  expect(getAgentEntry('rubrics.none')?.evalRubrics).toBeUndefined()
  expect(listRubrics('rubrics.none').every((entry) => entry.source === 'builtin')).toBe(true)
})

test('a sub-agent registers its own rubrics, not its parent', () => {
  expect(resolveRubricRef('rubrics.child', 'child_style')?.source).toBe('agent')
  expect(resolveRubricRef('rubrics.parent', 'child_style')).toBeNull()
})

test('an agent dropped after native registration fails takes its rubrics with it', () => {
  expect(getAgentEntry(NOT_REGISTERED_NATIVELY)).toBeUndefined()
  expect(resolveRubricRef(NOT_REGISTERED_NATIVELY, 'dropped_style')).toBeNull()
  expect(isKnownRubricRef('*', 'dropped_style')).toBe(false)
})

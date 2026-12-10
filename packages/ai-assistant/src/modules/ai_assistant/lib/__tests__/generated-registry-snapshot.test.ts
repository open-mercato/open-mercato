import { z } from 'zod'
import { compileAndImportGenerated } from '../generated-registry-loader'
import { getAgent, loadAgentRegistry, resetAgentRegistryForTests } from '../agent-registry'
import { loadGeneratedModuleAiTools } from '../tool-loader'
import { toolRegistry } from '../tool-registry'

jest.mock('@/.mercato/generated/ai-agents.generated', () => {
  throw new Error('[internal] Standalone registry alias unavailable')
}, { virtual: true })
jest.mock('@/.mercato/generated/ai-tools.generated', () => {
  throw new Error('[internal] Standalone registry alias unavailable')
}, { virtual: true })
jest.mock('../generated-registry-loader', () => ({
  findGeneratedFile: (fileName: string) => `/app/.mercato/generated/${fileName}`,
  compileAndImportGenerated: jest.fn(),
}))

const compileRegistry = jest.mocked(compileAndImportGenerated)
const agent = {
  id: 'example.snapshot', moduleId: 'example', label: 'Snapshot',
  description: 'Snapshot fixture', systemPrompt: 'Base', allowedTools: [],
}
const tool = {
  name: 'example.snapshot', description: 'Snapshot fixture', inputSchema: z.object({}),
  requiredFeatures: ['example.read'], handler: async () => ({ ok: true }),
}

beforeEach(() => {
  compileRegistry.mockReset()
  resetAgentRegistryForTests()
  toolRegistry.clear()
})

afterEach(() => {
  resetAgentRegistryForTests()
  toolRegistry.clear()
})

describe.each(['changed', 'failed'] as const)('registry changes during consumption: %s', (laterBuild) => {
  function subsequentBuild() {
    if (laterBuild === 'failed') {
      compileRegistry.mockRejectedValue(new Error('[internal] Later registry build failed'))
    } else {
      compileRegistry.mockResolvedValue({
        aiToolOverrideEntries: [], aiAgentOverrideEntries: [], aiAgentExtensionEntries: [],
      })
    }
  }

  it('applies tool disable policy from the same compiled module as its definitions', async () => {
    compileRegistry.mockResolvedValueOnce({
      aiToolConfigEntries: [{ moduleId: 'example', tools: [tool] }],
      aiToolOverrideEntries: [{ moduleId: 'example', overrides: { [tool.name]: null } }],
    })
    subsequentBuild()

    expect(await loadGeneratedModuleAiTools()).toBe(1)

    expect(toolRegistry.getTool(tool.name)).toBeUndefined()
    expect(compileRegistry).toHaveBeenCalledTimes(1)
  })

  it('applies agent replacements and extensions from the same compiled module as its definitions', async () => {
    compileRegistry.mockResolvedValueOnce({
      allAiAgents: [agent],
      aiAgentOverrideEntries: [{ moduleId: 'example', overrides: {
        [agent.id]: { ...agent, systemPrompt: 'Snapshot replacement' },
      } }],
      aiAgentExtensionEntries: [{ moduleId: 'example', extensions: [{
        targetAgentId: agent.id, appendSystemPrompt: 'Snapshot extension',
      }] }],
    })
    subsequentBuild()

    await loadAgentRegistry()

    expect(getAgent(agent.id)?.systemPrompt).toBe('Snapshot replacement\n\nSnapshot extension')
    expect(compileRegistry).toHaveBeenCalledTimes(1)
  })
})

it('shares one compiled agent snapshot across overlapping first callers', async () => {
  let finishBuild: (snapshot: Record<string, unknown>) => void = () => {
    throw new Error('[internal] Build resolver is not initialized')
  }
  let markBuildStarted: () => void = () => {
    throw new Error('[internal] Build start resolver is not initialized')
  }
  const buildStarted = new Promise<void>((resolve) => { markBuildStarted = resolve })
  const pendingBuild = new Promise<Record<string, unknown>>((resolve) => { finishBuild = resolve })
  compileRegistry.mockImplementationOnce(async () => {
    markBuildStarted()
    return pendingBuild
  })
  compileRegistry.mockResolvedValue({
    allAiAgents: [{ ...agent, systemPrompt: 'Later definition' }],
    aiAgentOverrideEntries: [{ moduleId: 'example', overrides: {
      [agent.id]: { ...agent, systemPrompt: 'Later replacement' },
    } }],
    aiAgentExtensionEntries: [{ moduleId: 'example', extensions: [{
      targetAgentId: agent.id, appendSystemPrompt: 'Later extension',
    }] }],
  })

  const firstCaller = loadAgentRegistry()
  await buildStarted
  const secondCaller = loadAgentRegistry()
  finishBuild({
    allAiAgents: [agent],
    aiAgentOverrideEntries: [{ moduleId: 'example', overrides: {
      [agent.id]: { ...agent, systemPrompt: 'First replacement' },
    } }],
    aiAgentExtensionEntries: [{ moduleId: 'example', extensions: [{
      targetAgentId: agent.id, appendSystemPrompt: 'First extension',
    }] }],
  })
  await Promise.all([firstCaller, secondCaller])

  expect(compileRegistry).toHaveBeenCalledTimes(1)
  expect(getAgent(agent.id)?.systemPrompt).toBe('First replacement\n\nFirst extension')
})

import type { AiAgentDefinition } from '../ai-agent-definition'
import * as generatedRegistryLoader from '../generated-registry-loader'
import {
  applyAgentExtensionEntriesForTests,
  applyAgentOverrideEntriesForTests,
  getAgent,
  listAgents,
  listAgentsByModule,
  loadAgentRegistry,
  registerRuntimeAiAgents,
  resetAgentRegistryForTests,
  seedAgentRegistryForTests,
} from '../agent-registry'

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

const testLogger = jest
  .requireMock('@open-mercato/shared/lib/logger')
  .createLogger('test') as Record<'debug' | 'info' | 'warn' | 'error', jest.Mock>


function makeAgent(overrides: Partial<AiAgentDefinition> & Pick<AiAgentDefinition, 'id' | 'moduleId'>): AiAgentDefinition {
  return {
    label: `${overrides.id} label`,
    description: `${overrides.id} description`,
    systemPrompt: 'You are a test agent.',
    allowedTools: [],
    ...overrides,
  }
}

describe('agent-registry', () => {
  beforeEach(() => {
    resetAgentRegistryForTests()
  })

  afterAll(() => {
    resetAgentRegistryForTests()
  })

  it('loads generated agents when present and otherwise falls back to an empty registry', async () => {
    const errorSpy = testLogger.error
    errorSpy.mockClear()

    await loadAgentRegistry()

    const agents = listAgents()
    if (errorSpy.mock.calls.length > 0) {
      expect(agents).toEqual([])
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Could not load ai-agents.generated.ts'),
        expect.any(Object),
      )
    } else {
      expect(agents.every((agent) => getAgent(agent.id) === agent)).toBe(true)
    }
    errorSpy.mockRestore()
  })

  it('populates the registry from a fixture `allAiAgents` array and returns entries via getAgent', () => {
    const catalogAgent = makeAgent({ id: 'catalog.merchandiser', moduleId: 'catalog' })
    const customersAgent = makeAgent({ id: 'customers.assistant', moduleId: 'customers' })

    seedAgentRegistryForTests([catalogAgent, customersAgent])

    expect(getAgent('catalog.merchandiser')).toBe(catalogAgent)
    expect(getAgent('customers.assistant')).toBe(customersAgent)
    expect(getAgent('unknown.agent')).toBeUndefined()
  })

  it('listAgents() returns all entries stable-sorted by id', () => {
    seedAgentRegistryForTests([
      makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
      makeAgent({ id: 'catalog.merchandiser', moduleId: 'catalog' }),
      makeAgent({ id: 'catalog.pricing', moduleId: 'catalog' }),
    ])

    expect(listAgents().map((agent) => agent.id)).toEqual([
      'catalog.merchandiser',
      'catalog.pricing',
      'customers.assistant',
    ])
  })

  it('listAgentsByModule filters on moduleId', () => {
    seedAgentRegistryForTests([
      makeAgent({ id: 'catalog.merchandiser', moduleId: 'catalog' }),
      makeAgent({ id: 'catalog.pricing', moduleId: 'catalog' }),
      makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
    ])

    expect(listAgentsByModule('catalog').map((agent) => agent.id)).toEqual([
      'catalog.merchandiser',
      'catalog.pricing',
    ])
    expect(listAgentsByModule('customers').map((agent) => agent.id)).toEqual([
      'customers.assistant',
    ])
    expect(listAgentsByModule('unknown')).toEqual([])
  })

  it('throws with both module ids when two entries share the same id', () => {
    const first = makeAgent({ id: 'catalog.merchandiser', moduleId: 'catalog' })
    const conflict = makeAgent({ id: 'catalog.merchandiser', moduleId: 'catalog_demo' })

    expect(() => seedAgentRegistryForTests([first, conflict])).toThrow(
      /Duplicate agent id "catalog\.merchandiser".*module "catalog".*module "catalog_demo"/
    )
  })

  it('skips malformed entries with a warning, valid entries still load', () => {
    const warnSpy = testLogger.warn
    warnSpy.mockClear()

    const valid = makeAgent({ id: 'catalog.merchandiser', moduleId: 'catalog' })
    const malformed = {
      id: 'catalog.broken',
      moduleId: 'catalog',
      label: 'broken',
      description: 'broken',
      allowedTools: [],
    } as unknown

    seedAgentRegistryForTests([malformed, valid])

    expect(getAgent('catalog.broken')).toBeUndefined()
    expect(getAgent('catalog.merchandiser')).toBe(valid)
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Skipping malformed agent entry')
    )
    warnSpy.mockRestore()
  })

  it('rejects an agent that uses the reserved raw-tool agent id with a logged error', () => {
    const errorSpy = testLogger.error
    errorSpy.mockClear()

    const reserved = makeAgent({ id: 'ai_assistant.raw_tool', moduleId: 'rogue' })
    const valid = makeAgent({ id: 'catalog.merchandiser', moduleId: 'catalog' })

    seedAgentRegistryForTests([reserved, valid])

    expect(getAgent('ai_assistant.raw_tool')).toBeUndefined()
    expect(getAgent('catalog.merchandiser')).toBe(valid)
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('reserved raw-tool agent id'),
      expect.objectContaining({ agentId: 'ai_assistant.raw_tool', moduleId: 'rogue' }),
    )
  })

  it('applies append, delete, and replace extensions to an existing agent', () => {
    seedAgentRegistryForTests([
      makeAgent({
        id: 'catalog.catalog_assistant',
        moduleId: 'catalog',
        systemPrompt: 'Base prompt.',
        allowedTools: ['catalog.list_products', 'catalog.get_product', 'catalog.old_tool'],
        suggestions: [
          { label: 'Find products', prompt: 'Find products' },
          { label: 'Old prompt', prompt: 'Old prompt' },
        ],
      }),
    ])

    applyAgentExtensionEntriesForTests([
      {
        targetAgentId: 'catalog.catalog_assistant',
        deleteAllowedTools: ['catalog.old_tool'],
        appendAllowedTools: ['example.catalog_stats', 'catalog.list_products'],
        replaceSystemPrompt: 'Replacement prompt.',
        appendSystemPrompt: 'Use example.catalog_stats for tenant-specific catalog metrics.',
        deleteSuggestions: ['Old prompt'],
        appendSuggestions: [
          { label: 'Show catalog stats', prompt: 'Show catalog stats' },
        ],
      },
    ])

    expect(getAgent('catalog.catalog_assistant')).toMatchObject({
      allowedTools: ['catalog.list_products', 'catalog.get_product', 'example.catalog_stats'],
      suggestions: [
        { label: 'Find products', prompt: 'Find products' },
        { label: 'Show catalog stats', prompt: 'Show catalog stats' },
      ],
    })
    expect(getAgent('catalog.catalog_assistant')?.systemPrompt).toBe(
      'Replacement prompt.\n\nUse example.catalog_stats for tenant-specific catalog metrics.',
    )
  })

  it('supports full tool and suggestion replacement in an extension', () => {
    seedAgentRegistryForTests([
      makeAgent({
        id: 'catalog.catalog_assistant',
        moduleId: 'catalog',
        allowedTools: ['catalog.list_products'],
        suggestions: [{ label: 'Find products', prompt: 'Find products' }],
      }),
    ])

    applyAgentExtensionEntriesForTests([
      {
        targetAgentId: 'catalog.catalog_assistant',
        replaceAllowedTools: ['example.catalog_stats'],
        replaceSuggestions: [
          { label: 'Show categories', prompt: 'Show categories' },
        ],
      },
    ])

    expect(getAgent('catalog.catalog_assistant')).toMatchObject({
      allowedTools: ['example.catalog_stats'],
      suggestions: [
        { label: 'Show categories', prompt: 'Show categories' },
      ],
    })
  })

  it('adds the internal task-plan tool only when taskPlan is enabled', () => {
    seedAgentRegistryForTests([
      makeAgent({
        id: 'customers.account_assistant',
        moduleId: 'customers',
        allowedTools: ['customers.list_people'],
        taskPlan: { enabled: true },
      }),
      makeAgent({
        id: 'catalog.catalog_assistant',
        moduleId: 'catalog',
        allowedTools: ['catalog.list_products', 'meta.update_task_plan'],
      }),
    ])

    expect(getAgent('customers.account_assistant')).toMatchObject({
      taskPlan: { enabled: true },
      allowedTools: ['customers.list_people', 'meta.update_task_plan'],
    })
    const catalogAgent = getAgent('catalog.catalog_assistant')
    expect(catalogAgent?.taskPlan).toBeUndefined()
    expect(catalogAgent?.allowedTools).toEqual(['catalog.list_products'])
  })

  it('lets extensions opt an existing agent in or out of visible task planning', () => {
    seedAgentRegistryForTests([
      makeAgent({
        id: 'catalog.catalog_assistant',
        moduleId: 'catalog',
        allowedTools: ['catalog.list_products'],
      }),
      makeAgent({
        id: 'customers.account_assistant',
        moduleId: 'customers',
        allowedTools: ['customers.list_people'],
        taskPlan: { enabled: true },
      }),
    ])

    applyAgentExtensionEntriesForTests([
      {
        targetAgentId: 'catalog.catalog_assistant',
        taskPlan: { enabled: true },
      },
      {
        targetAgentId: 'customers.account_assistant',
        taskPlan: { enabled: false },
      },
    ])

    expect(getAgent('catalog.catalog_assistant')).toMatchObject({
      taskPlan: { enabled: true },
      allowedTools: ['catalog.list_products', 'meta.update_task_plan'],
    })
    expect(getAgent('customers.account_assistant')).toMatchObject({
      taskPlan: { enabled: false },
      allowedTools: ['customers.list_people'],
    })
  })

  it('resetAgentRegistryForTests clears the cache so a subsequent seed sees fresh fixtures', () => {
    seedAgentRegistryForTests([
      makeAgent({ id: 'catalog.merchandiser', moduleId: 'catalog' }),
    ])
    expect(listAgents()).toHaveLength(1)

    resetAgentRegistryForTests()
    expect(listAgents()).toEqual([])

    seedAgentRegistryForTests([
      makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
    ])
    expect(listAgents().map((agent) => agent.id)).toEqual(['customers.assistant'])
  })

  it('loadAgentRegistry is idempotent — repeat calls do not duplicate entries', async () => {
    const errorSpy = testLogger.error
    errorSpy.mockClear()
    const findGenerated = jest.spyOn(generatedRegistryLoader, 'findGeneratedFile')
      .mockReturnValue('/app/.mercato/generated/ai-agents.generated.ts')
    const compileGenerated = jest.spyOn(generatedRegistryLoader, 'compileAndImportGenerated')
      .mockResolvedValue({ allAiAgents: [makeAgent({ id: 'example.agent', moduleId: 'example' })] })
    try {
      await loadAgentRegistry()
      await loadAgentRegistry()
      await loadAgentRegistry()

      expect(listAgents().map((agent) => agent.id)).toEqual(['example.agent'])
      expect(compileGenerated).toHaveBeenCalledTimes(1)
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      findGenerated.mockRestore()
      compileGenerated.mockRestore()
    }
  })

  describe('registerRuntimeAiAgents', () => {
    it('registers runtime agents alongside the generated ones', async () => {
      seedAgentRegistryForTests([makeAgent({ id: 'customers.assistant', moduleId: 'customers' })])

      const registered = await registerRuntimeAiAgents([
        makeAgent({ id: 'deals.health_check', moduleId: 'agent_examples', readOnly: true, mutationPolicy: 'read-only' }),
      ])

      expect(registered).toEqual(['deals.health_check'])
      expect(getAgent('deals.health_check')).toMatchObject({ readOnly: true, mutationPolicy: 'read-only' })
      expect(listAgents().map((agent) => agent.id)).toEqual(['customers.assistant', 'deals.health_check'])
    })

    it('never replaces an agent that is already registered', async () => {
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers', systemPrompt: 'original' }),
      ])

      const registered = await registerRuntimeAiAgents([
        makeAgent({ id: 'customers.assistant', moduleId: 'agent_examples', systemPrompt: 'impostor' }),
      ])

      expect(registered).toEqual([])
      expect(getAgent('customers.assistant')?.systemPrompt).toBe('original')
    })

    it('skips malformed candidates and the reserved raw-tool agent id', async () => {
      seedAgentRegistryForTests([])

      const registered = await registerRuntimeAiAgents([
        { id: 'broken.agent' },
        makeAgent({ id: 'ai_assistant.raw_tool', moduleId: 'agent_examples' }),
        makeAgent({ id: 'deals.ok', moduleId: 'agent_examples' }),
      ])

      expect(registered).toEqual(['deals.ok'])
      expect(getAgent('ai_assistant.raw_tool')).toBeUndefined()
      expect(getAgent('broken.agent')).toBeUndefined()
    })

    it('refuses a runtime agent whose id was disabled by an override', async () => {
      seedAgentRegistryForTests([
        makeAgent({ id: 'deals.health_check', moduleId: 'agent_examples' }),
        makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
      ])
      applyAgentOverrideEntriesForTests([
        { moduleId: 'app', overrides: { 'deals.health_check': null, 'deals.never_defined': null } },
      ])
      expect(getAgent('deals.health_check')).toBeUndefined()
      testLogger.warn.mockClear()

      const registered = await registerRuntimeAiAgents([
        makeAgent({ id: 'deals.health_check', moduleId: 'agent_orchestrator' }),
        makeAgent({ id: 'deals.never_defined', moduleId: 'agent_orchestrator' }),
      ])

      expect(registered).toEqual([])
      expect(getAgent('deals.health_check')).toBeUndefined()
      expect(getAgent('deals.never_defined')).toBeUndefined()
      expect(listAgents().map((agent) => agent.id)).toEqual(['customers.assistant'])
      expect(testLogger.warn).toHaveBeenCalledWith(
        'AI Agents — Skipping runtime agent whose id is disabled by an override',
        expect.objectContaining({ agentId: 'deals.health_check' }),
      )
    })

    it('still registers a runtime agent whose id is not disabled', async () => {
      seedAgentRegistryForTests([makeAgent({ id: 'deals.health_check', moduleId: 'agent_examples' })])
      applyAgentOverrideEntriesForTests([{ moduleId: 'app', overrides: { 'deals.health_check': null } }])

      const registered = await registerRuntimeAiAgents([
        makeAgent({ id: 'deals.stale_check', moduleId: 'agent_orchestrator' }),
      ])

      expect(registered).toEqual(['deals.stale_check'])
      expect(getAgent('deals.stale_check')).toMatchObject({ moduleId: 'agent_orchestrator' })
    })
  })
})

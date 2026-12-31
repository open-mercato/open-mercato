import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { z } from 'zod'
import { loadAuthoringCatalog } from '../lib/authoring/loadAuthoringCatalog'
import {
  AUTHOR_INSPECT_CATALOG_TOOL_ID,
  AUTHOR_PROPOSE_DRAFT_TOOL_ID,
} from '../lib/authoring/authoringConstants'
import { ACL_FEATURE_CATALOG_PROVIDERS_DI_KEY } from '@open-mercato/shared/lib/auth/featureCatalog'
import { features as aoFeatures } from '../acl'
import { INTERNAL_AO_TOOL_IDS } from '../lib/sdk/compileAgentDefinition'

const mockToolsMap = new Map<string, Record<string, unknown>>()
const mockSkills: Array<{
  id: string
  label: string
  description: string
  instructions?: string
  tools: string[]
}> = []
const mockProviders: Array<{
  id: string
  name: string
  defaultModel?: string
  defaultModels?: Array<{
    id: string
    name: string
    tags?: string[]
    inputModalities?: Array<'text' | 'image' | 'pdf'>
  }>
  isConfigured: () => boolean
}> = []
let mockAllowlistState = {
  knownProviderIds: ['openai'],
  effective: {
    providers: ['openai'],
    modelsByProvider: {} as Record<string, string[]>,
  },
  tenantSnapshot: null,
}
let mockVocabulary = {
  available: true,
  commandIds: new Set<string>(['customers.deals.set_stage']),
  activityTypeIds: new Set<string>(['SEND_EMAIL']),
}

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-loader', () => ({
  loadAllModuleTools: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-registry', () => ({
  getToolRegistry: () => ({
    getTools: () => mockToolsMap,
    getTool: (name: string) => mockToolsMap.get(name),
  }),
}))

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/llm-registry', () => ({
  llmProviderRegistry: {
    list: () => mockProviders,
  },
}))

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/model-allowlist', () => ({
  isProviderAllowedInEffective: (effective: { providers?: string[] }, providerId: string) =>
    !effective.providers || effective.providers.includes(providerId),
  isProviderModelAllowedInEffective: (
    effective: { modelsByProvider?: Record<string, string[]> },
    providerId: string,
    modelId: string,
  ) => {
    const allowed = effective.modelsByProvider?.[providerId]
    return !allowed || allowed.includes(modelId)
  },
  normalizeProviderId: (id: string) => id.toLowerCase(),
}))

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/data/repositories/AiAgentRuntimeOverrideRepository', () => ({
  AiAgentRuntimeOverrideRepository: jest.fn().mockImplementation(() => ({
    getDefault: jest.fn(async () => null),
  })),
}))

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/model-factory', () => ({
  createModelFactory: () => ({
    resolveModel: () => ({
      providerId: 'openai',
      modelId: 'gpt-5-mini',
      source: 'env_default',
    }),
  }),
}))

jest.mock('../lib/authoring/agentDefinitionValidation', () => {
  const actual = jest.requireActual('../lib/authoring/agentDefinitionValidation')
  return {
    ...actual,
    resolveEffectiveModelAllowlist: jest.fn(async () => mockAllowlistState),
  }
})

jest.mock('../lib/sdk/defineSkill', () => ({
  ensureSkillsLoaded: jest.fn(async () => undefined),
  listSkillEntries: () => mockSkills,
}))

jest.mock('../lib/runtime/actionVocabulary', () => ({
  loadActionVocabulary: jest.fn(async () => mockVocabulary),
  resolveServerActionRisk: (id: string) => (id === 'customers.deals.set_stage' ? 'medium' : 'low'),
}))

describe('loadAuthoringCatalog', () => {
  const fakeContainer = {} as AwilixContainer
  const fakeEm = {} as EntityManager

  beforeEach(() => {
    mockToolsMap.clear()
    mockSkills.length = 0
    mockProviders.length = 0

    mockToolsMap.set('customers.get_deal', {
      name: 'customers.get_deal',
      moduleId: 'customers',
      label: 'Get Deal',
      description: 'Read a single deal',
      inputSchema: z.object({}),
      isMutation: false,
      requiredFeatures: ['customers.deals.view'],
    })
    mockToolsMap.set('customers.delete_deal', {
      name: 'customers.delete_deal',
      moduleId: 'customers',
      label: 'Delete Deal',
      description: 'Delete a deal',
      inputSchema: z.object({}),
      isMutation: true,
      requiredFeatures: ['customers.deals.manage'],
    })
    mockToolsMap.set('sales.get_order', {
      name: 'sales.get_order',
      moduleId: 'sales',
      label: 'Get Order',
      description: 'Read a sales order',
      inputSchema: z.object({}),
      isMutation: false,
      requiredFeatures: ['sales.orders.view'],
    })
    mockToolsMap.set('agent_as_tool.run', {
      name: 'agent_as_tool.run',
      moduleId: 'sales',
      label: 'Agent As Tool',
      description: 'Wrapped agent',
      inputSchema: z.object({}),
      isMutation: false,
      agentRef: 'sales.helper',
      requiredFeatures: [],
    })
    mockToolsMap.set(AUTHOR_INSPECT_CATALOG_TOOL_ID, {
      name: AUTHOR_INSPECT_CATALOG_TOOL_ID,
      moduleId: 'agent_orchestrator',
      label: 'Inspect Catalog',
      description: 'Internal authoring tool',
      inputSchema: z.object({}),
      isMutation: false,
      requiredFeatures: ['agent_orchestrator.agents.author'],
    })
    mockToolsMap.set(AUTHOR_PROPOSE_DRAFT_TOOL_ID, {
      name: AUTHOR_PROPOSE_DRAFT_TOOL_ID,
      moduleId: 'agent_orchestrator',
      label: 'Propose Draft',
      description: 'Internal authoring tool',
      inputSchema: z.object({}),
      isMutation: false,
      requiredFeatures: ['agent_orchestrator.agents.author'],
    })

    mockSkills.push(
      {
        id: 'deals.stage_playbook',
        label: 'Deal Stage Playbook',
        description: 'Stage assessment rules',
        instructions: 'Evaluate deal stage against recent activities and email threads.',
        tools: ['customers.get_deal'],
      },
      {
        id: 'sales.order_playbook',
        label: 'Order Playbook',
        description: 'Requires sales.orders.view',
        tools: ['sales.get_order'],
      },
      {
        id: 'internal.meta_skill',
        label: 'Meta Skill',
        description: 'References internal tool',
        tools: [AUTHOR_INSPECT_CATALOG_TOOL_ID],
      },
    )

    mockProviders.push(
      {
        id: 'openai',
        name: 'OpenAI',
        defaultModel: 'gpt-5-mini',
        defaultModels: [
          { id: 'gpt-5-mini', name: 'GPT-5 Mini', tags: ['fast'], inputModalities: ['text', 'image', 'pdf'] },
          { id: 'gpt-5', name: 'GPT-5', tags: ['reasoning'], inputModalities: ['text', 'image', 'pdf'] },
        ],
        isConfigured: () => true,
      },
      {
        id: 'anthropic',
        name: 'Anthropic',
        defaultModel: 'claude-sonnet-4-5',
        defaultModels: [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }],
        isConfigured: () => true,
      },
    )

    mockAllowlistState = {
      knownProviderIds: ['openai', 'anthropic'],
      effective: {
        providers: ['openai'],
        modelsByProvider: { openai: ['gpt-5-mini'] },
      },
      tenantSnapshot: null,
    }
    mockVocabulary = {
      available: true,
      commandIds: new Set<string>(['customers.deals.set_stage']),
      activityTypeIds: new Set<string>(['SEND_EMAIL']),
    }
  })

  it('includes both authoring meta-tools in INTERNAL_AO_TOOL_IDS', () => {
    expect(INTERNAL_AO_TOOL_IDS).toContain(AUTHOR_INSPECT_CATALOG_TOOL_ID)
    expect(INTERNAL_AO_TOOL_IDS).toContain(AUTHOR_PROPOSE_DRAFT_TOOL_ID)
  })

  it('filters out mutation, agentRef, internal authoring tools, and unauthorized tools/skills', async () => {
    const catalog = await loadAuthoringCatalog({
      container: fakeContainer,
      em: fakeEm,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      callerAcl: {
        isSuperAdmin: false,
        features: ['agent_orchestrator.agents.author', 'customers.deals.view'],
      },
    })

    expect(catalog.tools.map((t) => t.id)).toEqual(['customers.get_deal'])
    expect(catalog.skills.map((s) => s.id)).toEqual(['deals.stage_playbook'])
    expect(catalog.allowedActions).toEqual([
      expect.objectContaining({ id: 'customers.deals.set_stage', kind: 'command', risk: 'medium' }),
      expect.objectContaining({ id: 'SEND_EMAIL', kind: 'activity', risk: 'low' }),
    ])
    expect(catalog.providers).toEqual([
      {
        id: 'openai',
        label: 'OpenAI',
        defaultModel: 'gpt-5-mini',
        models: [
          expect.objectContaining({
            id: 'gpt-5-mini',
            label: 'GPT-5 Mini',
            tags: ['fast'],
            inputModalities: ['text', 'image', 'pdf'],
          }),
        ],
      },
    ])
    expect(catalog.tools[0]?.estimatedTokens).toBeGreaterThan(0)
    expect(catalog.skills[0]?.estimatedTokens).toBeGreaterThan(0)
    expect(catalog.attachmentLimits).toEqual(
      expect.objectContaining({
        defaults: expect.objectContaining({ maxCount: expect.any(Number) }),
        ceilings: expect.objectContaining({ maxCount: expect.any(Number) }),
      }),
    )
    expect(catalog.availableFeatures?.map((feature) => feature.id)).toEqual(['agent_orchestrator.agents.author'])
    expect(catalog.resolvedDefault).toEqual({
      providerId: 'openai',
      modelId: 'gpt-5-mini',
      source: 'env_default',
    })
  })

  it('still excludes internal authoring tools and mutation tools even for superadmin callers', async () => {
    const catalog = await loadAuthoringCatalog({
      container: fakeContainer,
      em: fakeEm,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      callerAcl: {
        isSuperAdmin: true,
        features: [],
      },
    })

    expect(catalog.tools.map((t) => t.id)).toEqual(['customers.get_deal', 'sales.get_order'])
    expect(catalog.skills.map((s) => s.id)).toEqual(['deals.stage_playbook', 'sales.order_playbook'])
    expect(catalog.availableFeatures?.map((feature) => feature.id)).toEqual(
      expect.arrayContaining(aoFeatures.map((feature) => feature.id)),
    )
  })

  it('resolves model prices once in the caller scope and preserves exact monetary snapshots', async () => {
    const getCurrency = jest.fn(async () => ({ code: 'USD', decimalPlaces: 4, symbol: '$' }))
    const catalog = await loadAuthoringCatalog({
      container: {
        resolve: (key: string) => key === 'currencyPrecisionService' ? { getCurrency } : undefined,
      } as unknown as AwilixContainer,
      em: fakeEm,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      callerAcl: { isSuperAdmin: true, features: [] },
    })

    expect(getCurrency).toHaveBeenCalledTimes(1)
    expect(getCurrency).toHaveBeenCalledWith({ code: 'USD', tenantId: 'tenant-1', organizationId: 'org-1' })
    const pricing = catalog.providers[0]?.models[0]?.pricing
    expect(pricing?.inputPerMillionUsd).toMatchObject({
      amount: expect.any(String),
      currencyCode: 'USD',
      currencyDecimalPlaces: 4,
    })
    expect(pricing?.outputPerMillionUsd).toMatchObject({
      amount: expect.any(String),
      currencyCode: 'USD',
      currencyDecimalPlaces: 4,
    })
  })

  it('keeps the catalog usable without monetary estimates when USD cannot be resolved', async () => {
    const catalog = await loadAuthoringCatalog({
      container: fakeContainer,
      em: fakeEm,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      callerAcl: { isSuperAdmin: true, features: [] },
    })

    expect(catalog.providers.length).toBeGreaterThan(0)
    expect(catalog.providers[0]?.models[0]?.pricing).toBeUndefined()
  })

  it('offers granted runtime-provided ACL features and survives a failing provider', async () => {
    const listFeatures = jest.fn(async () => [
      { id: 'entities.records.secret.view', title: 'View secret records', module: 'entities' },
      { id: 'entities.records.other.view', title: 'View other records', module: 'entities' },
    ])
    const providers = [
      { listFeatures: jest.fn(async () => { throw new Error('catalog offline') }) },
      { listFeatures },
    ]
    const catalog = await loadAuthoringCatalog({
      container: {
        resolve: (key: string) => {
          if (key === ACL_FEATURE_CATALOG_PROVIDERS_DI_KEY) return providers
          throw new Error(`[internal] unexpected resolve("${key}")`)
        },
      } as unknown as AwilixContainer,
      em: fakeEm,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      callerAcl: {
        isSuperAdmin: false,
        features: ['agent_orchestrator.agents.author', 'entities.records.secret.view'],
      },
    })

    expect(listFeatures).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-1' }))
    expect(catalog.availableFeatures).toEqual([
      expect.objectContaining({ id: 'agent_orchestrator.agents.author' }),
      { id: 'entities.records.secret.view', title: 'View secret records', module: 'entities' },
    ])
  })
})

import type { AwilixContainer } from 'awilix'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { McpToolContext } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'
import {
  AGENT_AUTHOR_ID,
  AGENT_DRAFT_CARD_COMPONENT_ID,
  AUTHOR_INSPECT_CATALOG_TOOL_ID,
  AUTHOR_PROPOSE_DRAFT_TOOL_ID,
} from '../lib/authoring/authoringConstants'
import {
  authorInspectCatalogTool,
  authorProposeDraftTool,
  buildDraftCardPayload,
  cardPayloadToBaseDraft,
  loadAuthoringBaseDraft,
  type AgentDraftCardPayload,
} from '../lib/authoring/authoringTools'
import {
  AGENT_DEFINITION_MAX_SAMPLE_INPUT_BYTES,
  compileAgentDefinition,
  AgentDefinitionCompileError,
} from '../lib/sdk/compileAgentDefinition'
import { buildManagedProposalSchema, defaultResearchSchema } from '../lib/authoring/outcomeSchemaBuilders'
import type { AuthoringCatalogDto } from '../components/authoring/types'

const mockLoadAuthoringCatalog = jest.fn<Promise<AuthoringCatalogDto>, unknown[]>()
const mockValidateAndCompile = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockGetTranscript = jest.fn()
const mockSkillMap = new Map<string, { id: string; label: string; description: string; instructions: string; tools: string[] }>()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/conversation-storage', () => ({
  createConversationStorage: () => ({
    getTranscript: (...args: unknown[]) => mockGetTranscript(...args),
  }),
}))

jest.mock('../lib/authoring/loadAuthoringCatalog', () => ({
  loadAuthoringCatalog: (...args: unknown[]) => mockLoadAuthoringCatalog(...args),
}))

jest.mock('../lib/authoring/agentDefinitionValidation', () => {
  const actual = jest.requireActual('../lib/authoring/agentDefinitionValidation')
  return {
    ...actual,
    validateAndCompileAgentDefinition: (...args: unknown[]) => mockValidateAndCompile(...args),
  }
})

jest.mock('../lib/sdk/defineSkill', () => ({
  ensureSkillsLoaded: jest.fn(async () => undefined),
  getSkillEntry: (id: string) => mockSkillMap.get(id),
}))

function createMockContainer(options?: {
  acl?: { isSuperAdmin: boolean; features: string[]; organizations?: string[] | null } | null
  slugCount?: number
}) {
  const acl =
    options?.acl !== undefined
      ? options.acl
      : {
          isSuperAdmin: false,
          features: ['agent_orchestrator.agents.author', 'agent_orchestrator.agents.run', 'customers.deals.view'],
          organizations: ['org-1'],
        }
  const em = {
    fork: () => em,
    count: jest.fn(async () => options?.slugCount ?? 0),
  }
  const rbacService = {
    loadAcl: jest.fn(async () => acl),
  }
  const container = {
    resolve: (name: string) => {
      if (name === 'em') return em
      if (name === 'rbacService') return rbacService
      return null
    },
  } as unknown as AwilixContainer
  return { container, em, rbacService }
}

function makeCtx(
  container: AwilixContainer,
  overrides: Partial<McpToolContext> = {},
): McpToolContext {
  return {
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userId: 'user-1',
    container: container as unknown as McpToolContext['container'],
    userFeatures: ['agent_orchestrator.agents.author'],
    isSuperAdmin: false,
    ...overrides,
  }
}

describe('authoringAssistantTools', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockSkillMap.clear()
    mockSkillMap.set('deals.stage_playbook', {
      id: 'deals.stage_playbook',
      label: 'Deal Stage Playbook',
      description: 'Deal rules',
      instructions: 'Assess stage progression.',
      tools: ['customers.analyze_deals'],
    })
    mockFindOneWithDecryption.mockResolvedValue(null)
    mockFindWithDecryption.mockResolvedValue([])
    mockGetTranscript.mockResolvedValue(null)
    mockValidateAndCompile.mockImplementation(async (params: { input: { requiredFeatures?: string[] } }) => ({
      entry: {
        requiredFeatures: params.input.requiredFeatures?.length
          ? params.input.requiredFeatures
          : ['agent_orchestrator.agents.run'],
      },
      resolvedTools: [],
    }))
    mockLoadAuthoringCatalog.mockResolvedValue({
      tools: [
        {
          id: 'customers.get_deal',
          moduleId: 'customers',
          label: 'Get Deal',
          description: 'Read a deal with related records',
          requiredFeatures: ['customers.deals.view'],
        },
        {
          id: 'customers.analyze_deals',
          moduleId: 'customers',
          label: 'Analyze Deals',
          description: 'Aggregate open deals',
          requiredFeatures: ['customers.deals.view'],
        },
      ],
      skills: [
        {
          id: 'deals.stage_playbook',
          label: 'Deal Stage Playbook',
          description: 'Stage assessment guidance',
          tools: ['customers.analyze_deals'],
        },
      ],
      allowedActions: [
        { id: 'set_stage', kind: 'command', label: 'Set stage', risk: 'medium' },
        { id: 'notify_owner', kind: 'activity', label: 'Notify owner', risk: 'low' },
      ],
      providers: [
        {
          id: 'openai',
          label: 'OpenAI',
          defaultModel: 'gpt-5-mini',
          models: [{ id: 'gpt-5-mini', label: 'GPT-5 Mini' }],
        },
      ],
      resolvedDefault: { providerId: 'openai', modelId: 'gpt-5-mini', source: 'env_default' },
    })
  })

  describe('INTERNAL_AO_TOOL_IDS compile guard', () => {
    it.each([AUTHOR_INSPECT_CATALOG_TOOL_ID, AUTHOR_PROPOSE_DRAFT_TOOL_ID])(
      'rejects attaching internal authoring tool %s on UI-defined agents with 422 agent_definition_forbidden_tool',
      async (toolId) => {
        await expect(
          compileAgentDefinition(
            {
              slug: 'self_author',
              label: 'Self Author',
              description: 'Tries to attach internal meta-tool',
              agentType: 'researcher',
              resultKind: 'research',
              instructions: 'Inspect catalog.',
              tools: [toolId],
              skills: [],
              outcomeSchema: defaultResearchSchema(),
            },
            {
              mode: 'authoring',
              deps: {
                getTool: (id) => ({ name: id, isMutation: false, requiredFeatures: [] }),
              },
            },
          ),
        ).rejects.toMatchObject<Partial<AgentDefinitionCompileError>>({
          status: 422,
          code: 'agent_definition_forbidden_tool',
        })
      },
    )
  })

  describe('author_inspect_catalog', () => {
    it('fails closed when organization scope or caller authorization is missing', async () => {
      const { container } = createMockContainer()
      const missingOrg = await authorInspectCatalogTool.handler(
        {},
        makeCtx(container, { organizationId: null }),
      )
      expect(missingOrg).toMatchObject({ ok: false, code: 'organization_scope_required' })

      const { container: wrongOrgContainer } = createMockContainer({
        acl: { isSuperAdmin: false, features: ['agent_orchestrator.agents.author'], organizations: ['org-other'] },
      })
      const wrongOrg = await authorInspectCatalogTool.handler({}, makeCtx(wrongOrgContainer))
      expect(wrongOrg).toMatchObject({ ok: false, code: 'organization_scope_required' })

      // Fail closed when `acl.organizations` is omitted (`undefined`) for a non-superadmin.
      const { container: undefinedOrgsContainer } = createMockContainer({
        acl: { isSuperAdmin: false, features: ['agent_orchestrator.agents.author'] },
      })
      const undefinedOrgs = await authorInspectCatalogTool.handler({}, makeCtx(undefinedOrgsContainer))
      expect(undefinedOrgs).toMatchObject({ ok: false, code: 'organization_scope_required' })
    })

    it('returns compact unfiltered catalog capped at 40/20/40 without descriptions, and includes truncated descriptions when filtered', async () => {
      const manyTools = Array.from({ length: 45 }, (_, idx) => ({
        id: `mod${idx % 3}.tool_${idx}`,
        moduleId: `mod${idx % 3}`,
        label: `Tool ${idx}`,
        description: `Long description ${'x'.repeat(200)}`,
        requiredFeatures: [],
      }))
      mockLoadAuthoringCatalog.mockResolvedValueOnce({
        tools: manyTools,
        skills: [],
        allowedActions: [],
        providers: [],
        resolvedDefault: null,
      })

      const { container } = createMockContainer()
      const unfiltered = (await authorInspectCatalogTool.handler({}, makeCtx(container))) as Record<string, unknown>
      expect(unfiltered.ok).toBe(true)
      expect(unfiltered.truncated).toBe(true)
      expect((unfiltered.tools as Array<Record<string, unknown>>)).toHaveLength(40)
      expect('description' in (unfiltered.tools as Array<Record<string, unknown>>)[0]).toBe(false)
      expect(unfiltered.availableModules).toEqual(['mod0', 'mod1', 'mod2'])
      expect(unfiltered.totalCounts).toEqual({ tools: 45, skills: 0, allowedActions: 0 })

      mockLoadAuthoringCatalog.mockResolvedValueOnce({
        tools: manyTools,
        skills: [],
        allowedActions: [],
        providers: [],
        resolvedDefault: null,
      })
      const filtered = (await authorInspectCatalogTool.handler(
        { moduleId: 'mod1', query: 'tool_1' },
        makeCtx(container),
      )) as Record<string, unknown>
      expect(filtered.ok).toBe(true)
      const firstFiltered = (filtered.tools as Array<{ description?: string }>)[0]
      expect(firstFiltered?.description).toBeDefined()
      expect(firstFiltered!.description!.length).toBeLessThanOrEqual(160)
    })
  })

  describe('author_propose_draft', () => {
    it('emits a validated New turn-1 proposal draft with default envelope, skill deduplication, gaps, and unrestricted warning', async () => {
      const { container } = createMockContainer()
      const enqueued: Array<{ componentId: string; payload: unknown }> = []
      const result = (await authorProposeDraftTool.handler(
        {
          summary: 'Drafted deal triage proposal agent',
          gaps: ['Slack alert integration is not installed'],
          draft: {
            slug: 'deal_triage',
            label: 'Deal Triage',
            description: 'Triage stalled deals and propose actions',
            agentType: 'decision_maker',
            resultKind: 'proposal',
            instructions: 'Analyze open deals and recommend next stage.',
            tools: ['customers.get_deal', 'customers.analyze_deals'],
            skills: ['deals.stage_playbook'],
            allowedActions: [],
          },
        },
        makeCtx(container, {
          uiParts: { enqueue: (part) => enqueued.push(part as { componentId: string; payload: unknown }) },
        }),
      )) as Record<string, unknown>

      expect(result.ok).toBe(true)
      expect(result.isPatch).toBe(false)
      expect(result.uiPartEmitted).toBe(true)
      expect(result.gaps).toEqual(['Slack alert integration is not installed'])
      expect(result.warnings).toEqual([expect.stringContaining('Unrestricted actions')])
      expect(enqueued).toHaveLength(1)
      expect(enqueued[0].componentId).toBe(AGENT_DRAFT_CARD_COMPONENT_ID)
      const card = enqueued[0].payload as AgentDraftCardPayload
      expect(card.organizationId).toBe('org-1')
      expect(Number.isFinite(Date.parse(card.generatedAt))).toBe(true)
      // Tool contributed by `deals.stage_playbook` is moved to inheritedTools and stripped from direct tools.
      expect(card.draft.tools).toEqual(['customers.get_deal'])
      expect(card.draft.inheritedTools).toEqual(['customers.analyze_deals'])
      expect(card.draft.allowedActions).toBeNull()
      // Default proposal envelope built when neither schema field was supplied.
      expect((card.draft.outcomeSchema.required as string[])).toContain('options')
    })

    it('returns inline draft when ctx.uiParts is absent (MCP / direct execution)', async () => {
      const { container } = createMockContainer()
      const result = (await authorProposeDraftTool.handler(
        {
          summary: 'Research summary agent',
          draft: {
            slug: 'deal_summary',
            label: 'Deal Summary',
            description: 'Summarize customer deals',
            agentType: 'researcher',
            resultKind: 'research',
            instructions: 'Summarize active deals.',
            tools: ['customers.get_deal'],
            skills: [],
          },
        },
        makeCtx(container, { uiParts: undefined }),
      )) as Record<string, unknown>

      expect(result.ok).toBe(true)
      expect(result.uiPartEmitted).toBe(false)
      expect(result.draft).toMatchObject({ slug: 'deal_summary', resultKind: 'research' })
    })

    it.each([
      ['missing type: object', { properties: { stage: { type: 'string' } } }],
      ['bare field map', { stage: { type: 'string' } }],
      ['nullable object', { type: 'object', nullable: true, properties: { stage: { type: 'string' } } }],
      ['empty properties', { type: 'object', properties: {} }],
    ])('rejects malformed proposalPayloadSchema (%s) fail-closed without enqueuing UI part', async (_label, badSchema) => {
      const { container } = createMockContainer()
      const enqueue = jest.fn()
      const result = (await authorProposeDraftTool.handler(
        {
          summary: 'Bad payload schema',
          draft: {
            slug: 'bad_proposal',
            label: 'Bad Proposal',
            description: 'Test',
            agentType: 'action',
            resultKind: 'proposal',
            instructions: 'Propose stage changes.',
            allowedActions: ['set_stage'],
            proposalPayloadSchema: badSchema,
          },
        },
        makeCtx(container, { uiParts: { enqueue } }),
      )) as Record<string, unknown>

      expect(result.ok).toBe(false)
      expect(result.code).toBe('agent_definition_invalid_outcome_schema')
      expect(result.fieldErrors).toMatchObject({ proposalPayloadSchema: [expect.any(String)] })
      expect(String(result.error)).toContain('resend the complete patch')
      expect(enqueue).not.toHaveBeenCalled()
    })

    it('rejects proposalPayloadSchema when effective resultKind is research', async () => {
      const { container } = createMockContainer()
      const enqueue = jest.fn()
      const result = (await authorProposeDraftTool.handler(
        {
          summary: 'Research with proposalPayloadSchema',
          draft: {
            slug: 'bad_research',
            label: 'Bad Research',
            description: 'Test',
            agentType: 'researcher',
            resultKind: 'research',
            instructions: 'Summarize.',
            proposalPayloadSchema: { type: 'object', properties: { stage: { type: 'string' } } },
          },
        },
        makeCtx(container, { uiParts: { enqueue } }),
      )) as Record<string, unknown>

      expect(result.ok).toBe(false)
      expect(result.code).toBe('agent_definition_invalid_outcome_schema')
      expect(result.fieldErrors).toMatchObject({ proposalPayloadSchema: [expect.stringContaining('research')] })
      expect(enqueue).not.toHaveBeenCalled()
    })

    it('merges Turn 2 patch over Turn 1 persisted card via ctx.sessionId and computes changedFields', async () => {
      const { container } = createMockContainer()
      const turn1Card = buildDraftCardPayload({
        organizationId: 'org-1',
        generatedAt: '2026-12-29T10:00:00.000Z',
        isPatch: false,
        changedFields: [],
        summary: 'Turn 1',
        gaps: [],
        warnings: [],
        inheritedTools: [],
        merged: {
          slug: 'deal_triage',
          label: 'Deal Triage',
          description: 'Original description',
          agentType: 'decision_maker',
          resultKind: 'proposal',
          instructions: 'Original long instructions.',
          tools: ['customers.get_deal'],
          skills: [],
          allowedActions: ['set_stage'],
          facts: null,
          outcomeSchema: buildManagedProposalSchema(
            { type: 'object', properties: { stage: { type: 'string' } }, required: ['stage'] },
            ['set_stage'],
          ),
          defaultProvider: 'openai',
          defaultModel: 'gpt-5-mini',
          modelSettings: { temperature: 0.2, topP: 0.9 },
          maxSteps: 6,
          sampleInput: { dealId: 'd-1' },
          requiredFeatures: ['agent_orchestrator.agents.run', 'customers.deals.view'],
        },
      })

      mockGetTranscript.mockResolvedValue({
        conversation: { ownerUserId: 'user-1', agentId: AGENT_AUTHOR_ID },
        messages: [
          {
            role: 'assistant',
            createdAt: new Date('2026-12-29T10:00:05.000Z'),
            uiParts: [{ componentId: AGENT_DRAFT_CARD_COMPONENT_ID, payload: turn1Card }],
          },
        ],
        nextCursor: null,
      })

      const enqueued: Array<{ payload: AgentDraftCardPayload }> = []
      const result = (await authorProposeDraftTool.handler(
        {
          summary: 'Added notify_owner action and Caseload fact',
          draft: {
            allowedActions: ['set_stage', 'notify_owner'],
            facts: [{ label: 'Deal value', source: 'input', path: 'deal.value', format: 'number' }],
          },
        },
        makeCtx(container, {
          sessionId: 'conv-turn-2',
          uiParts: { enqueue: (p) => enqueued.push(p as { payload: AgentDraftCardPayload }) },
        }),
      )) as Record<string, unknown>

      expect(result.ok).toBe(true)
      expect(result.isPatch).toBe(true)
      expect(result.changedFields).toEqual(expect.arrayContaining(['allowedActions', 'facts', 'outcomeSchema']))
      const card = enqueued[0].payload
      // Untouched fields preserved verbatim, including opaque `topP` and `requiredFeatures`.
      expect(card.draft.instructions).toBe('Original long instructions.')
      expect(card.draft.preservedModelSettings).toEqual({ topP: 0.9 })
      expect(card.draft.requiredFeaturesText).toBe('agent_orchestrator.agents.run, customers.deals.view')
      // `allowedActions` patch synced envelope action `type` node via `updateProposalAllowedActions`.
      const actionsTypeNode = (
        ((((card.draft.outcomeSchema.properties as Record<string, unknown>).options as Record<string, unknown>)
          .items as Record<string, unknown>).properties as Record<string, unknown>).actions as Record<string, unknown>
      ).items as { properties: { type: { enum?: string[]; const?: string } } }
      expect(actionsTypeNode.properties.type.enum).toEqual(['set_stage', 'notify_owner'])
    })

    it('same-turn multi-field retry: failed patch is not persisted and resending full patch keeps all requested fields', async () => {
      const { container } = createMockContainer()
      const baseCard = buildDraftCardPayload({
        organizationId: 'org-1',
        generatedAt: '2026-12-29T10:00:00.000Z',
        isPatch: false,
        changedFields: [],
        summary: 'Base',
        gaps: [],
        warnings: [],
        inheritedTools: [],
        merged: {
          slug: 'deal_triage',
          label: 'Original Label',
          description: 'Desc',
          agentType: 'researcher',
          resultKind: 'research',
          instructions: 'Original instructions.',
          tools: [],
          skills: [],
          allowedActions: null,
          facts: null,
          outcomeSchema: defaultResearchSchema(),
          defaultProvider: null,
          defaultModel: null,
          modelSettings: null,
          maxSteps: null,
          sampleInput: null,
          requiredFeatures: ['agent_orchestrator.agents.run'],
        },
      })
      mockGetTranscript.mockResolvedValue({
        conversation: { ownerUserId: 'user-1', agentId: AGENT_AUTHOR_ID },
        messages: [
          {
            role: 'assistant',
            createdAt: new Date('2026-12-29T10:00:02.000Z'),
            uiParts: [{ componentId: AGENT_DRAFT_CARD_COMPONENT_ID, payload: baseCard }],
          },
        ],
        nextCursor: null,
      })

      mockValidateAndCompile.mockRejectedValueOnce(
        new CrudHttpError(400, {
          error: 'Model not allowlisted',
          code: 'model_not_allowlisted',
          fieldErrors: { defaultModel: ['Model is not permitted by organization allowlist'] },
        }),
      )
      const failed = (await authorProposeDraftTool.handler(
        {
          summary: 'Update label and model',
          draft: {
            label: 'Updated Label',
            defaultProvider: 'openai',
            defaultModel: 'forbidden-model',
          },
        },
        makeCtx(container, { sessionId: 'conv-retry' }),
      )) as Record<string, unknown>

      expect(failed.ok).toBe(false)
      expect(failed.code).toBe('model_not_allowlisted')
      expect(String(failed.error)).toContain('defaultModel')
      expect(String(failed.error)).toContain('resend the complete patch')

      // Retry with complete patch relative to base: both label and repaired model land.
      const enqueued: Array<{ payload: AgentDraftCardPayload }> = []
      const retried = (await authorProposeDraftTool.handler(
        {
          summary: 'Update label and allowlisted model',
          draft: {
            label: 'Updated Label',
            defaultProvider: 'openai',
            defaultModel: 'gpt-5-mini',
          },
        },
        makeCtx(container, {
          sessionId: 'conv-retry',
          uiParts: { enqueue: (p) => enqueued.push(p as { payload: AgentDraftCardPayload }) },
        }),
      )) as Record<string, unknown>

      expect(retried.ok).toBe(true)
      expect(enqueued[0].payload.draft.label).toBe('Updated Label')
      expect(enqueued[0].payload.draft.defaultModel).toBe('gpt-5-mini')
    })

    it('Edit freshness: card generated (T1) -> manual save (T2) -> stream persisted (T3) selects DB row; forged future generatedAt is clamped by createdAt', async () => {
      const { container, em } = createMockContainer()
      const dbRow = {
        slug: 'deal_triage',
        label: 'Manually Saved Label',
        description: '', // empty description (valid Save limit 0..4000)
        agentType: 'researcher',
        resultKind: 'research',
        instructions: 'Saved instructions',
        tools: [],
        skills: [],
        allowedActions: null,
        facts: null,
        outcomeSchema: defaultResearchSchema(),
        defaultProvider: null,
        defaultModel: null,
        modelSettings: { topP: 0.85 },
        maxSteps: null,
        sampleInput: JSON.stringify({ dealId: 'unwrapped-1' }), // encrypted string unwrapped via normalizeStoredSampleInput
        requiredFeatures: ['agent_orchestrator.agents.run'],
        updatedAt: new Date('2026-12-29T10:00:05.000Z'), // T2
      }
      mockFindOneWithDecryption.mockResolvedValue(dbRow)

      // Scenario A: card generated at T1 (10:00:01) < T2 (10:00:05) < message.createdAt T3 (10:00:10)
      const olderCard = buildDraftCardPayload({
        organizationId: 'org-1',
        generatedAt: '2026-12-29T10:00:01.000Z', // T1
        isPatch: false,
        changedFields: [],
        summary: 'Pre-save card',
        gaps: [],
        warnings: [],
        inheritedTools: [],
        merged: {
          slug: 'deal_triage',
          label: 'Stale Card Label',
          description: 'x'.repeat(600), // >500 chars (valid Save limit)
          agentType: 'researcher',
          resultKind: 'research',
          instructions: 'Card instructions',
          tools: [],
          skills: [],
          allowedActions: null,
          facts: null,
          outcomeSchema: defaultResearchSchema(),
          defaultProvider: null,
          defaultModel: null,
          modelSettings: null,
          maxSteps: null,
          sampleInput: null,
          requiredFeatures: ['agent_orchestrator.agents.run'],
        },
      })
      mockGetTranscript.mockResolvedValueOnce({
        conversation: { ownerUserId: 'user-1', agentId: AGENT_AUTHOR_ID },
        messages: [
          {
            role: 'assistant',
            createdAt: new Date('2026-12-29T10:00:10.000Z'), // T3
            uiParts: [{ componentId: AGENT_DRAFT_CARD_COMPONENT_ID, payload: olderCard }],
          },
        ],
        nextCursor: null,
      })

      const baseA = await loadAuthoringBaseDraft({
        container,
        em: em as never,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        userId: 'user-1',
        conversationId: 'conv-edit',
        existingAgentId: 'custom.deal_triage',
      })
      expect(baseA?.source).toBe('database')
      expect(baseA?.draft.label).toBe('Manually Saved Label')
      expect(baseA?.draft.sampleInput).toEqual({ dealId: 'unwrapped-1' })

      // Scenario B: forged future generatedAt (2099) clamped by message.createdAt (10:00:02 < T2 10:00:05)
      const forgedCard: AgentDraftCardPayload = {
        ...olderCard,
        generatedAt: '2099-01-01T00:00:00.000Z',
      }
      mockGetTranscript.mockResolvedValueOnce({
        conversation: { ownerUserId: 'user-1', agentId: AGENT_AUTHOR_ID },
        messages: [
          {
            role: 'assistant',
            createdAt: new Date('2026-12-29T10:00:02.000Z'),
            uiParts: [{ componentId: AGENT_DRAFT_CARD_COMPONENT_ID, payload: forgedCard }],
          },
        ],
        nextCursor: null,
      })

      const baseB = await loadAuthoringBaseDraft({
        container,
        em: em as never,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        userId: 'user-1',
        conversationId: 'conv-edit',
        existingAgentId: 'custom.deal_triage',
      })
      expect(baseB?.source).toBe('database')
      expect(baseB?.draft.label).toBe('Manually Saved Label')
    })

    it('hydrates Save-limit labels (121-160 chars) & descriptions (empty / >500 chars) and skips malformed cards or shared participants', async () => {
      const { container, em } = createMockContainer()
      const validLongCard = buildDraftCardPayload({
        organizationId: 'org-1',
        generatedAt: '2026-12-29T12:00:00.000Z',
        isPatch: false,
        changedFields: [],
        summary: 'Valid long Save-limit card',
        gaps: [],
        warnings: [],
        inheritedTools: [],
        merged: {
          slug: 'long_meta',
          label: 'L'.repeat(150),
          description: 'D'.repeat(800),
          agentType: 'researcher',
          resultKind: 'research',
          instructions: 'Read carefully.',
          tools: [],
          skills: [],
          allowedActions: null,
          facts: null,
          outcomeSchema: defaultResearchSchema(),
          defaultProvider: null,
          defaultModel: null,
          modelSettings: null,
          maxSteps: null,
          sampleInput: null,
          requiredFeatures: ['agent_orchestrator.agents.run'],
        },
      })
      const malformedCardMissingDate = { ...validLongCard, generatedAt: 'not-a-date' }
      const malformedCardBadJson = {
        ...validLongCard,
        draft: { ...validLongCard.draft, sampleInputText: '{broken json' },
      }

      // First: bad JSON sampleInputText card returns null from cardPayloadToBaseDraft
      expect(cardPayloadToBaseDraft(malformedCardBadJson)).toBeNull()

      // Newer malformed cards fall through to the older valid Save-limit card.
      mockGetTranscript.mockResolvedValueOnce({
        conversation: { ownerUserId: 'user-1', agentId: AGENT_AUTHOR_ID },
        messages: [
          {
            role: 'assistant',
            createdAt: new Date('2026-12-29T12:00:01.000Z'),
            uiParts: [{ componentId: AGENT_DRAFT_CARD_COMPONENT_ID, payload: validLongCard }],
          },
          {
            role: 'assistant',
            createdAt: new Date('2026-12-29T12:01:00.000Z'),
            uiParts: [
              { componentId: AGENT_DRAFT_CARD_COMPONENT_ID, payload: malformedCardBadJson },
              { componentId: AGENT_DRAFT_CARD_COMPONENT_ID, payload: malformedCardMissingDate },
            ],
          },
        ],
        nextCursor: null,
      })

      const hydrated = await loadAuthoringBaseDraft({
        container,
        em: em as never,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        userId: 'user-1',
        conversationId: 'conv-fallthrough',
      })
      expect(hydrated?.source).toBe('conversation')
      expect(hydrated?.draft.label).toBe('L'.repeat(150))
      expect(hydrated?.draft.description).toBe('D'.repeat(800))

      // Shared conversation participant (ownerUserId !== userId) is denied!
      mockGetTranscript.mockResolvedValueOnce({
        conversation: { ownerUserId: 'other-owner', agentId: AGENT_AUTHOR_ID },
        messages: [
          {
            role: 'assistant',
            createdAt: new Date('2026-12-29T12:00:01.000Z'),
            uiParts: [{ componentId: AGENT_DRAFT_CARD_COMPONENT_ID, payload: validLongCard }],
          },
        ],
        nextCursor: null,
      })
      const sharedResult = await loadAuthoringBaseDraft({
        container,
        em: em as never,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        userId: 'user-1',
        conversationId: 'conv-shared',
      })
      expect(sharedResult).toBeNull()

      // Same owner but different agentId conversation is also ignored.
      mockGetTranscript.mockResolvedValueOnce({
        conversation: { ownerUserId: 'user-1', agentId: 'customers.account_assistant' },
        messages: [
          {
            role: 'assistant',
            createdAt: new Date('2026-12-29T12:00:01.000Z'),
            uiParts: [{ componentId: AGENT_DRAFT_CARD_COMPONENT_ID, payload: validLongCard }],
          },
        ],
        nextCursor: null,
      })
      const wrongAgentResult = await loadAuthoringBaseDraft({
        container,
        em: em as never,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        userId: 'user-1',
        conversationId: 'conv-other-agent',
      })
      expect(wrongAgentResult).toBeNull()
    })

    it('enforces truncation overwrite guard on instructions, outcomeSchema, and proposalPayloadSchema while allowing allowedActions-only patches', async () => {
      const { container } = createMockContainer()
      const hugeProps: Record<string, unknown> = {}
      for (let i = 0; i < 80; i += 1) {
        hugeProps[`field_${i}`] = { type: 'string', description: 'Long schema property description '.repeat(2) }
      }
      const hugeProposalSchema = buildManagedProposalSchema(
        { type: 'object', properties: hugeProps, required: ['field_0'] },
        ['set_stage'],
      )
      mockFindOneWithDecryption.mockResolvedValue({
        slug: 'big_agent',
        label: 'Big Agent',
        description: 'Has truncated fields',
        agentType: 'decision_maker',
        resultKind: 'proposal',
        instructions: 'I'.repeat(5_000),
        tools: [],
        skills: [],
        allowedActions: ['set_stage'],
        facts: null,
        outcomeSchema: hugeProposalSchema,
        defaultProvider: null,
        defaultModel: null,
        modelSettings: null,
        maxSteps: null,
        sampleInput: null,
        requiredFeatures: ['agent_orchestrator.agents.run'],
        updatedAt: new Date('2026-12-29T10:00:00.000Z'),
      })

      // 1. Overwriting truncated instructions without confirmation is blocked.
      const blockedInstr = (await authorProposeDraftTool.handler(
        {
          summary: 'Rewrite instructions',
          existingAgentId: 'custom.big_agent',
          draft: { instructions: 'Short replacement' },
        },
        makeCtx(container),
      )) as Record<string, unknown>
      expect(blockedInstr.ok).toBe(false)
      expect(blockedInstr.code).toBe('truncated_field_overwrite_blocked')

      // 2. Overwriting truncated outcomeSchema via proposalPayloadSchema without confirmation is blocked.
      const blockedPayload = (await authorProposeDraftTool.handler(
        {
          summary: 'Rewrite payload schema',
          existingAgentId: 'custom.big_agent',
          draft: {
            proposalPayloadSchema: { type: 'object', properties: { stage: { type: 'string' } } },
          },
        },
        makeCtx(container),
      )) as Record<string, unknown>
      expect(blockedPayload.ok).toBe(false)
      expect(blockedPayload.code).toBe('truncated_field_overwrite_blocked')

      // 3. Patching allowedActions alone does NOT trigger the truncation guard and updates the envelope type node.
      const allowedOnly = (await authorProposeDraftTool.handler(
        {
          summary: 'Add notify_owner action',
          existingAgentId: 'custom.big_agent',
          draft: { allowedActions: ['set_stage', 'notify_owner'] },
        },
        makeCtx(container),
      )) as Record<string, unknown>
      expect(allowedOnly.ok).toBe(true)

      // 4. With confirmOverwriteTruncatedFields: true, overwrite succeeds and Edit-mode slug stays locked.
      const confirmed = (await authorProposeDraftTool.handler(
        {
          summary: 'Explicit rewrite of instructions',
          existingAgentId: 'custom.big_agent',
          confirmOverwriteTruncatedFields: true,
          draft: { slug: 'attempted_rename', instructions: 'Explicit new instructions' },
        },
        makeCtx(container),
      )) as { ok: boolean; draft: { slug: string; instructions: string } }
      expect(confirmed.ok).toBe(true)
      expect(confirmed.draft.slug).toBe('big_agent')
      expect(confirmed.draft.instructions).toBe('Explicit new instructions')
    })

    it('preserves custom research outcomeSchema on patch and defaults to defaultResearchSchema when switching proposal -> research', async () => {
      const { container } = createMockContainer()
      const customResearchSchema = {
        type: 'object',
        properties: { riskScore: { type: 'number' } },
        required: ['riskScore'],
        additionalProperties: false,
      }
      mockFindOneWithDecryption.mockResolvedValueOnce({
        slug: 'custom_researcher',
        label: 'Researcher',
        description: 'Desc',
        agentType: 'researcher',
        resultKind: 'research',
        instructions: 'Score risk.',
        tools: [],
        skills: [],
        allowedActions: null,
        facts: null,
        outcomeSchema: customResearchSchema,
        defaultProvider: null,
        defaultModel: null,
        modelSettings: null,
        maxSteps: null,
        sampleInput: null,
        requiredFeatures: ['agent_orchestrator.agents.run'],
        updatedAt: new Date('2026-12-29T10:00:00.000Z'),
      })

      const patchedResearch = (await authorProposeDraftTool.handler(
        {
          summary: 'Rename label only',
          existingAgentId: 'custom.custom_researcher',
          draft: { label: 'Risk Researcher' },
        },
        makeCtx(container),
      )) as { ok: boolean; draft: { outcomeSchema: Record<string, unknown> } }
      expect(patchedResearch.ok).toBe(true)
      expect(patchedResearch.draft.outcomeSchema).toEqual(customResearchSchema)

      // Now switch proposal -> research without providing outcomeSchema: defaults to defaultResearchSchema() and clears allowedActions/facts.
      mockFindOneWithDecryption.mockResolvedValueOnce({
        slug: 'switch_agent',
        label: 'Switch Agent',
        description: 'Desc',
        agentType: 'decision_maker',
        resultKind: 'proposal',
        instructions: 'Decide.',
        tools: [],
        skills: [],
        allowedActions: ['set_stage'],
        facts: [{ label: 'Value', source: 'input', path: 'value' }],
        outcomeSchema: buildManagedProposalSchema({}, ['set_stage']),
        defaultProvider: null,
        defaultModel: null,
        modelSettings: null,
        maxSteps: null,
        sampleInput: null,
        requiredFeatures: ['agent_orchestrator.agents.run'],
        updatedAt: new Date('2026-12-29T10:00:00.000Z'),
      })

      const switched = (await authorProposeDraftTool.handler(
        {
          summary: 'Convert to research',
          existingAgentId: 'custom.switch_agent',
          draft: { resultKind: 'research', agentType: 'researcher' },
        },
        makeCtx(container),
      )) as {
        ok: boolean
        draft: { outcomeSchema: Record<string, unknown>; allowedActions: null; facts: unknown[] }
      }
      expect(switched.ok).toBe(true)
      expect(switched.draft.outcomeSchema).toEqual(defaultResearchSchema())
      expect(switched.draft.allowedActions).toBeNull()
      expect(switched.draft.facts).toEqual([])
    })

    it('rejects duplicate slug in create mode, oversized sampleInput (> 32 KB), and formats ACL missingFeatures / fallback errors for LLM', async () => {
      const { container: dupContainer } = createMockContainer({ slugCount: 1 })
      const dupRes = (await authorProposeDraftTool.handler(
        {
          summary: 'Duplicate slug',
          draft: {
            slug: 'existing_slug',
            label: 'Existing',
            description: 'Desc',
            agentType: 'researcher',
            resultKind: 'research',
            instructions: 'Do work.',
          },
        },
        makeCtx(dupContainer),
      )) as Record<string, unknown>
      expect(dupRes.ok).toBe(false)
      expect(dupRes.code).toBe('agent_definition_slug_exists')
      expect(String(dupRes.error)).toContain('existing_slug')

      const { container } = createMockContainer()
      const oversizedSample = (await authorProposeDraftTool.handler(
        {
          summary: 'Oversized sampleInput',
          draft: {
            slug: 'big_sample',
            label: 'Big Sample',
            description: 'Desc',
            agentType: 'researcher',
            resultKind: 'research',
            instructions: 'Do work.',
            sampleInput: { blob: 'a'.repeat(AGENT_DEFINITION_MAX_SAMPLE_INPUT_BYTES + 100) },
          },
        },
        makeCtx(container),
      )) as Record<string, unknown>
      expect(oversizedSample.ok).toBe(false)
      expect(oversizedSample.code).toBe('agent_definition_invalid_sample_input')

      // Upstream 403 missingFeatures (tool ACL escalation)
      mockValidateAndCompile.mockRejectedValueOnce(
        new CrudHttpError(403, {
          error: 'Caller lacks required features for one or more attached tools/skills: sales.orders.view',
          code: 'agent_definition_tool_acl_escalation',
          missingFeatures: ['sales.orders.view'],
        }),
      )
      const aclErr = (await authorProposeDraftTool.handler(
        {
          summary: 'Unauthorized tool',
          draft: {
            slug: 'escalate_tool',
            label: 'Escalate',
            description: 'Desc',
            agentType: 'researcher',
            resultKind: 'research',
            instructions: 'Do work.',
            tools: ['sales.get_order'],
          },
        },
        makeCtx(container),
      )) as Record<string, unknown>
      expect(aclErr.ok).toBe(false)
      expect(aclErr.code).toBe('agent_definition_tool_acl_escalation')
      expect(aclErr.missingFeatures).toEqual(['sales.orders.view'])
      expect(String(aclErr.error)).toContain('missingFeatures: sales.orders.view')

      // Upstream error with neither fieldErrors nor missingFeatures -> fallback message
      mockValidateAndCompile.mockRejectedValueOnce(
        new CrudHttpError(503, {
          error: 'Action vocabulary temporarily unavailable',
          code: 'agent_definition_action_vocabulary_unavailable',
        }),
      )
      const fallbackErr = (await authorProposeDraftTool.handler(
        {
          summary: 'Fallback error',
          draft: {
            slug: 'vocab_down',
            label: 'Vocab Down',
            description: 'Desc',
            agentType: 'decision_maker',
            resultKind: 'proposal',
            instructions: 'Do work.',
            allowedActions: ['set_stage'],
          },
        },
        makeCtx(container),
      )) as Record<string, unknown>
      expect(fallbackErr.ok).toBe(false)
      expect(fallbackErr.code).toBe('agent_definition_action_vocabulary_unavailable')
      expect(String(fallbackErr.error)).toContain('Action vocabulary temporarily unavailable')

      // Upstream 403 feature ACL escalation (`missingFeatures`) and 422 unknown feature (`fieldErrors`).
      mockValidateAndCompile.mockRejectedValueOnce(
        new CrudHttpError(403, {
          error: 'Caller cannot declare requiredFeatures they do not hold: sales.admin',
          code: 'agent_definition_feature_acl_escalation',
          missingFeatures: ['sales.admin'],
        }),
      )
      const featureAclErr = (await authorProposeDraftTool.handler(
        {
          summary: 'Unheld requiredFeature',
          draft: {
            slug: 'escalate_feature',
            label: 'Escalate Feature',
            description: 'Desc',
            agentType: 'researcher',
            resultKind: 'research',
            instructions: 'Do work.',
            requiredFeatures: ['sales.admin'],
          },
        },
        makeCtx(container),
      )) as Record<string, unknown>
      expect(featureAclErr.ok).toBe(false)
      expect(featureAclErr.code).toBe('agent_definition_feature_acl_escalation')
      expect(featureAclErr.missingFeatures).toEqual(['sales.admin'])
      expect(String(featureAclErr.error)).toContain('missingFeatures: sales.admin')

      mockValidateAndCompile.mockRejectedValueOnce(
        new CrudHttpError(422, {
          error: 'Unknown ACL feature(s) in requiredFeatures: nonexistent.feature',
          code: 'agent_definition_unknown_feature',
          fieldErrors: { requiredFeatures: ['Unknown feature "nonexistent.feature"'] },
        }),
      )
      const unknownFeatureErr = (await authorProposeDraftTool.handler(
        {
          summary: 'Unknown requiredFeature',
          draft: {
            slug: 'unknown_feature',
            label: 'Unknown Feature',
            description: 'Desc',
            agentType: 'researcher',
            resultKind: 'research',
            instructions: 'Do work.',
            requiredFeatures: ['nonexistent.feature'],
          },
        },
        makeCtx(container),
      )) as Record<string, unknown>
      expect(unknownFeatureErr.ok).toBe(false)
      expect(unknownFeatureErr.code).toBe('agent_definition_unknown_feature')
      expect(String(unknownFeatureErr.error)).toContain('requiredFeatures')

      // Malformed requiredFeatures item returns structured LLM-readable validation_error instead of throwing.
      const malformedFeature = (await authorProposeDraftTool.handler(
        {
          summary: 'Malformed feature',
          draft: {
            slug: 'bad_feature_syntax',
            label: 'Bad Feature',
            description: 'Desc',
            agentType: 'researcher',
            resultKind: 'research',
            instructions: 'Do work.',
            requiredFeatures: ['bad feature with spaces'],
          },
        },
        makeCtx(container),
      )) as Record<string, unknown>
      expect(malformedFeature.ok).toBe(false)
      expect(malformedFeature.code).toBe('validation_error')
      expect(String(malformedFeature.error)).toContain('resend the complete patch')
    })

    it('syncs allowedActions null -> [single] (const) and [single] -> null/[] (unrestricted warning) and clears defaultModel on provider switch', async () => {
      const { container } = createMockContainer()
      mockFindOneWithDecryption.mockResolvedValue({
        slug: 'action_sync_agent',
        label: 'Action Sync',
        description: 'Desc',
        agentType: 'decision_maker',
        resultKind: 'proposal',
        instructions: 'Propose actions.',
        tools: [],
        skills: [],
        allowedActions: null,
        facts: null,
        outcomeSchema: buildManagedProposalSchema(
          { type: 'object', properties: { stage: { type: 'string' } }, required: ['stage'] },
          [],
        ),
        defaultProvider: 'openai',
        defaultModel: 'gpt-5-mini',
        modelSettings: null,
        maxSteps: null,
        sampleInput: null,
        requiredFeatures: ['agent_orchestrator.agents.run'],
        updatedAt: new Date('2026-12-29T10:00:00.000Z'),
      })

      // 1. null -> ['set_stage'] adds const: 'set_stage' and clears defaultModel when switching provider
      const narrowed = (await authorProposeDraftTool.handler(
        {
          summary: 'Restrict to set_stage and switch provider',
          existingAgentId: 'custom.action_sync_agent',
          draft: {
            allowedActions: ['set_stage'],
            defaultProvider: 'anthropic',
          },
        },
        makeCtx(container),
      )) as {
        ok: boolean
        warnings: string[]
        draft: {
          allowedActions: string[] | null
          defaultProvider: string | null
          defaultModel: string | null
          outcomeSchema: Record<string, unknown>
        }
      }
      expect(narrowed.ok).toBe(true)
      expect(narrowed.warnings).toEqual([])
      expect(narrowed.draft.allowedActions).toEqual(['set_stage'])
      expect(narrowed.draft.defaultProvider).toBe('anthropic')
      expect(narrowed.draft.defaultModel).toBeNull()
      const narrowedTypeNode = (
        ((((narrowed.draft.outcomeSchema.properties as Record<string, unknown>).options as Record<string, unknown>)
          .items as Record<string, unknown>).properties as Record<string, unknown>).actions as Record<string, unknown>
      ).items as { properties: { type: { const?: string; enum?: string[] } } }
      expect(narrowedTypeNode.properties.type.const).toBe('set_stage')
      expect(narrowedTypeNode.properties.type.enum).toBeUndefined()

      // 2. ['set_stage'] -> [] normalizes to null, strips const/enum, and emits unrestricted warning
      mockFindOneWithDecryption.mockResolvedValueOnce({
        slug: 'action_sync_agent',
        label: 'Action Sync',
        description: 'Desc',
        agentType: 'decision_maker',
        resultKind: 'proposal',
        instructions: 'Propose actions.',
        tools: [],
        skills: [],
        allowedActions: ['set_stage'],
        facts: null,
        outcomeSchema: narrowed.draft.outcomeSchema,
        defaultProvider: 'openai',
        defaultModel: 'gpt-5-mini',
        modelSettings: null,
        maxSteps: null,
        sampleInput: null,
        requiredFeatures: ['agent_orchestrator.agents.run'],
        updatedAt: new Date('2026-12-29T10:00:00.000Z'),
      })
      const widened = (await authorProposeDraftTool.handler(
        {
          summary: 'Make actions unrestricted',
          existingAgentId: 'custom.action_sync_agent',
          draft: { allowedActions: [] },
        },
        makeCtx(container),
      )) as {
        ok: boolean
        warnings: string[]
        draft: { allowedActions: string[] | null; outcomeSchema: Record<string, unknown> }
      }
      expect(widened.ok).toBe(true)
      expect(widened.draft.allowedActions).toBeNull()
      expect(widened.warnings).toEqual([expect.stringContaining('Unrestricted actions')])
      const widenedTypeNode = (
        ((((widened.draft.outcomeSchema.properties as Record<string, unknown>).options as Record<string, unknown>)
          .items as Record<string, unknown>).properties as Record<string, unknown>).actions as Record<string, unknown>
      ).items as { properties: { type: { type: string; const?: string; enum?: string[] } } }
      expect(widenedTypeNode.properties.type.type).toBe('string')
      expect(widenedTypeNode.properties.type.const).toBeUndefined()
      expect(widenedTypeNode.properties.type.enum).toBeUndefined()
    })

    it('fails closed in Edit mode when existingAgentId does not exist in DB (no stale conversation card fallback)', async () => {
      const { container, em } = createMockContainer()
      const staleCard = buildDraftCardPayload({
        organizationId: 'org-1',
        generatedAt: '2026-12-29T12:00:00.000Z',
        isPatch: false,
        changedFields: [],
        summary: 'Stale card from before agent deletion',
        gaps: [],
        warnings: [],
        inheritedTools: [],
        merged: {
          slug: 'deleted_agent',
          label: 'Deleted Agent',
          description: 'Previously existed',
          agentType: 'researcher',
          resultKind: 'research',
          instructions: 'Old prompt',
          tools: [],
          skills: [],
          allowedActions: null,
          facts: null,
          outcomeSchema: defaultResearchSchema(),
          defaultProvider: null,
          defaultModel: null,
          modelSettings: null,
          maxSteps: null,
          sampleInput: null,
          requiredFeatures: ['agent_orchestrator.agents.run'],
        },
      })

      mockGetTranscript.mockResolvedValue({
        conversation: { ownerUserId: 'user-1', agentId: AGENT_AUTHOR_ID },
        messages: [
          {
            role: 'assistant',
            createdAt: new Date('2026-12-29T12:00:05.000Z'),
            uiParts: [{ componentId: AGENT_DRAFT_CARD_COMPONENT_ID, payload: staleCard }],
          },
        ],
        nextCursor: null,
      })

      // loadAuthoringBaseDraft must return null in Edit mode when DB has no row for existingAgentId.
      const base = await loadAuthoringBaseDraft({
        container,
        em: em as never,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        userId: 'user-1',
        conversationId: 'conv-deleted',
        existingAgentId: 'custom.deleted_agent',
      })
      expect(base).toBeNull()

      // Even when all 6 creation fields are supplied, Edit mode must fail closed with agent_definition_not_found.
      const result = (await authorProposeDraftTool.handler(
        {
          summary: 'Attempt edit on deleted agent',
          existingAgentId: 'custom.deleted_agent',
          draft: {
            slug: 'deleted_agent',
            label: 'Deleted Agent',
            description: 'Attempt to recreate via edit',
            agentType: 'researcher',
            resultKind: 'research',
            instructions: 'Should not succeed',
          },
        },
        makeCtx(container, { sessionId: 'conv-deleted' }),
      )) as { ok: boolean; code?: string; error?: string }

      expect(result.ok).toBe(false)
      expect(result.code).toBe('agent_definition_not_found')
    })

    it('rejects explicit non-empty allowedActions on research drafts instead of silently dropping them', async () => {
      const { container } = createMockContainer()
      const result = (await authorProposeDraftTool.handler(
        {
          summary: 'Research draft with stray allowedActions',
          draft: {
            slug: 'research_with_actions',
            label: 'Research With Actions',
            description: 'Should be rejected',
            agentType: 'researcher',
            resultKind: 'research',
            instructions: 'Summarize pipeline health.',
            allowedActions: ['set_stage'],
          },
        },
        makeCtx(container),
      )) as { ok: boolean; code?: string; error?: string }

      expect(result.ok).toBe(false)
      expect(result.code).toBe('agent_definition_allowed_actions_not_permitted')
    })
  })
})

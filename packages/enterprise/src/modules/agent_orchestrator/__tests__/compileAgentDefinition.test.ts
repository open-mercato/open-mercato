/** @jest-environment node */
import {
  AGENT_DEFINITION_SLUG_REGEX,
  AgentDefinitionCompileError,
  AgentDefinitionStaleError,
  buildDegradedStaleAgentEntry,
  compileAgentDefinition,
  computeUiAgentDefinitionHash,
  INTERNAL_AO_TOOL_IDS,
  validateProposalEnvelopeSchema,
  type CompileToolLike,
} from '../lib/sdk/compileAgentDefinition'
import type { SkillRegistryEntry } from '../lib/sdk/defineSkill'
import type { JsonSchemaNode } from '../lib/sdk/outcomeSchema'
import type { ActionVocabulary } from '../lib/runtime/actionVocabulary'
import { resolveAgentDefinitionHash } from '../lib/trace/definitionHash'
import { resolveManifestAgentSource } from '../lib/trace/runManifestEntry'
import { normalizeProposalEnvelope } from '../data/proposalEnvelope'

const READ_TOOL: CompileToolLike = {
  name: 'customers.list_people',
  isMutation: false,
  requiredFeatures: ['customers.people.view'],
}

const SKILL_READ_TOOL: CompileToolLike = {
  name: 'sales.get_order',
  isMutation: false,
  requiredFeatures: ['sales.orders.view'],
}

const MUTATION_TOOL: CompileToolLike = {
  name: 'customers.create_person',
  isMutation: true,
  requiredFeatures: ['customers.people.manage'],
}

const AGENT_REF_TOOL: CompileToolLike = {
  name: 'customers.run_assistant',
  isMutation: false,
  requiredFeatures: ['customers.people.view'],
  agentRef: { agentId: 'customers.assistant' },
}

const SKILL_GOOD: SkillRegistryEntry = {
  id: 'sales.order_context',
  moduleId: 'sales',
  label: 'Order Context',
  description: 'Reads order details',
  instructions: 'Always inspect the order currency before summarizing.',
  tools: ['sales.get_order'],
}

const SKILL_WITH_MUTATION: SkillRegistryEntry = {
  id: 'bad.mutation_skill',
  moduleId: 'bad',
  label: 'Bad Skill',
  description: 'Contains a mutation tool',
  instructions: 'Mutates data',
  tools: ['customers.create_person'],
}

const SKILL_WITH_AGENT_REF: SkillRegistryEntry = {
  id: 'bad.agent_ref_skill',
  moduleId: 'bad',
  label: 'AgentRef Skill',
  description: 'Contains an agent-as-tool',
  instructions: 'Calls another agent',
  tools: ['customers.run_assistant'],
}

const VOCABULARY: ActionVocabulary = {
  commandIds: new Set(['sales.orders.update_status', 'customers.deals.update']),
  activityTypeIds: new Set(['SEND_EMAIL', 'EMIT_EVENT']),
  available: true,
}

function makeDeps(overrides?: {
  tools?: Record<string, CompileToolLike>
  skills?: Record<string, SkillRegistryEntry>
  vocabulary?: ActionVocabulary
}) {
  const tools = overrides?.tools ?? {
    [READ_TOOL.name]: READ_TOOL,
    [SKILL_READ_TOOL.name]: SKILL_READ_TOOL,
    [MUTATION_TOOL.name]: MUTATION_TOOL,
    [AGENT_REF_TOOL.name]: AGENT_REF_TOOL,
  }
  const skills = overrides?.skills ?? {
    [SKILL_GOOD.id]: SKILL_GOOD,
    [SKILL_WITH_MUTATION.id]: SKILL_WITH_MUTATION,
    [SKILL_WITH_AGENT_REF.id]: SKILL_WITH_AGENT_REF,
  }
  const vocabulary = overrides?.vocabulary ?? VOCABULARY
  return {
    getTool: (id: string) => tools[id],
    getSkill: (id: string) => skills[id],
    loadVocabulary: async () => vocabulary,
  }
}

function validResearchSchema(): JsonSchemaNode {
  return {
    type: 'object',
    properties: {
      summary: { type: 'string' },
      score: { type: 'number', minimum: 0, maximum: 100 },
      notes: { type: 'string' },
    },
    required: ['summary'],
  }
}

function validProposalSchema(typeNode: JsonSchemaNode = { type: 'string', enum: ['sales.orders.update_status'] }): JsonSchemaNode {
  return {
    type: 'object',
    properties: {
      rationale: { type: 'string' },
      options: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            label: { type: 'string' },
            rationale: { type: 'string' },
            confidence: { type: 'number', minimum: 0, maximum: 1 },
            actions: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'object',
                properties: {
                  type: typeNode,
                  payload: {
                    type: 'object',
                    properties: {
                      orderId: { type: 'string' },
                      status: { type: 'string' },
                    },
                    required: ['orderId'],
                  },
                  risk: { type: 'string', enum: ['low', 'medium', 'high'] },
                },
                required: ['type', 'payload'],
              },
            },
          },
          required: ['actions'],
        },
      },
    },
    required: ['options'],
  }
}

describe('compileAgentDefinition', () => {
  it('compiles a research UI agent with strict modelSchema, skill merging, and authored/effective separation', async () => {
    const compiled = await compileAgentDefinition(
      {
        slug: 'deal_triage',
        version: 2,
        label: 'Deal Triage',
        description: 'Summarizes deal health',
        agentType: 'researcher',
        resultKind: 'research',
        instructions: 'Analyze the deal carefully.',
        tools: ['customers.list_people'],
        skills: ['sales.order_context'],
        outcomeSchema: validResearchSchema(),
        defaultProvider: 'openai',
        defaultModel: 'gpt-4o-mini',
        modelSettings: { temperature: 0.2, maxOutputTokens: 1024 },
        maxSteps: 6,
        sampleInput: { dealId: 'deal-1' },
      },
      { deps: makeDeps() },
    )

    expect(compiled.entry.id).toBe('custom.deal_triage')
    expect(compiled.entry.definitionSource).toBe('ui')
    expect(compiled.entry.version).toBe(2)
    expect(compiled.entry.tools).toEqual(['customers.list_people'])
    expect(compiled.entry.effectiveTools).toEqual(['customers.list_people', 'sales.get_order'])
    expect(compiled.entry.instructions).toBe('Analyze the deal carefully.')
    expect(compiled.entry.effectiveInstructions).toContain('## Skill: Order Context')
    expect(compiled.entry.effectiveInstructions).toContain(SKILL_GOOD.instructions)
    expect(compiled.entry.requiredFeatures).toContain('agent_orchestrator.agents.run')
    expect(compiled.entry.modelSchema).toBeDefined()
    expect(compiled.entry.normalizeModelOutput).toBeDefined()

    // Strict model output with null for optional `notes` normalizes back cleanly for authored schema.
    const normalized = compiled.entry.normalizeModelOutput!({
      kind: 'research',
      data: { summary: 'Healthy', score: null, notes: null },
    })
    expect(compiled.entry.schema.safeParse(normalized).success).toBe(true)

    // Trace manifest agent source and definition hash read directly from UI entry.
    expect(resolveManifestAgentSource(compiled.entry)).toBe('ui')
    expect(resolveAgentDefinitionHash(compiled.entry)).toBe(compiled.definitionHash)
  })

  it('enforces the 57-char slug boundary so custom.<slug> stays <= 64 chars for OpenAI schemaName', async () => {
    const slug57 = `a${'b'.repeat(56)}`
    const slug58 = `a${'b'.repeat(57)}`
    expect(slug57).toHaveLength(57)
    expect(slug58).toHaveLength(58)
    expect(AGENT_DEFINITION_SLUG_REGEX.test(slug57)).toBe(true)
    expect(AGENT_DEFINITION_SLUG_REGEX.test(slug58)).toBe(false)

    const ok = await compileAgentDefinition(
      {
        slug: slug57,
        label: 'Max Slug',
        description: 'Boundary test',
        agentType: 'researcher',
        resultKind: 'research',
        instructions: 'Run check.',
        tools: [],
        skills: [],
        outcomeSchema: validResearchSchema(),
      },
      { deps: makeDeps() },
    )
    expect(ok.entry.id.length).toBe(64)
    expect(ok.entry.id.replace(/\W+/g, '_').length).toBe(64)

    await expect(
      compileAgentDefinition(
        {
          slug: slug58,
          label: 'Too Long',
          description: 'Boundary test',
          agentType: 'researcher',
          resultKind: 'research',
          instructions: 'Run check.',
          tools: [],
          skills: [],
          outcomeSchema: validResearchSchema(),
        },
        { deps: makeDeps() },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'agent_definition_invalid_slug' })
  })

  it('rejects mutation tools, unknown tools, agentRef tools, and internal AO tools (authored and skill-contributed)', async () => {
    const base = {
      slug: 'guard_check',
      label: 'Guard',
      description: 'Tests tool gates',
      agentType: 'researcher' as const,
      resultKind: 'research' as const,
      instructions: 'Do work.',
      skills: [] as string[],
      outcomeSchema: validResearchSchema(),
    }

    await expect(
      compileAgentDefinition({ ...base, tools: ['customers.create_person'] }, { deps: makeDeps() }),
    ).rejects.toMatchObject({ status: 422, code: 'agent_definition_mutation_tool_forbidden' })

    await expect(
      compileAgentDefinition({ ...base, tools: ['does.not.exist'] }, { deps: makeDeps() }),
    ).rejects.toMatchObject({ status: 422, code: 'agent_definition_unknown_tool' })

    await expect(
      compileAgentDefinition({ ...base, tools: ['customers.run_assistant'] }, { deps: makeDeps() }),
    ).rejects.toMatchObject({ status: 422, code: 'agent_definition_forbidden_tool' })

    for (const internalToolId of INTERNAL_AO_TOOL_IDS) {
      await expect(
        compileAgentDefinition({ ...base, tools: [internalToolId] }, { deps: makeDeps() }),
      ).rejects.toMatchObject({ status: 422, code: 'agent_definition_forbidden_tool' })
    }

    // Skill-contributed mutation / agentRef tools are rejected too.
    await expect(
      compileAgentDefinition({ ...base, tools: [], skills: ['bad.mutation_skill'] }, { deps: makeDeps() }),
    ).rejects.toMatchObject({ status: 422, code: 'agent_definition_mutation_tool_forbidden' })

    await expect(
      compileAgentDefinition({ ...base, tools: [], skills: ['bad.agent_ref_skill'] }, { deps: makeDeps() }),
    ).rejects.toMatchObject({ status: 422, code: 'agent_definition_forbidden_tool' })
  })

  it('rejects defaultModel without defaultProvider and validates modelSettings with aiAgentHttpCallSettingsSchema', async () => {
    const base = {
      slug: 'model_check',
      label: 'Model Check',
      description: 'Validates model fields',
      agentType: 'researcher' as const,
      resultKind: 'research' as const,
      instructions: 'Run.',
      tools: [] as string[],
      skills: [] as string[],
      outcomeSchema: validResearchSchema(),
    }

    await expect(
      compileAgentDefinition(
        { ...base, defaultProvider: null, defaultModel: 'gpt-4o' },
        { deps: makeDeps() },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'agent_definition_model_requires_provider' })

    // Rejects providerOptions (forbidden at HTTP boundary) and over-cap settings.
    await expect(
      compileAgentDefinition(
        { ...base, modelSettings: { providerOptions: { openai: { reasoningEffort: 'high' } } } },
        { deps: makeDeps() },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'agent_definition_invalid_model_settings' })

    await expect(
      compileAgentDefinition(
        { ...base, modelSettings: { temperature: 3.5 } },
        { deps: makeDeps() },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'agent_definition_invalid_model_settings' })

    await expect(
      compileAgentDefinition(
        { ...base, modelSettings: { maxOutputTokens: 999999 } },
        { deps: makeDeps() },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'agent_definition_invalid_model_settings' })

    // Accepts reasoningEffort alongside maxOutputTokens and rejects invalid reasoningEffort values.
    const compiledWithReasoning = await compileAgentDefinition(
      {
        ...base,
        defaultProvider: 'openai',
        defaultModel: 'gpt-5-mini',
        modelSettings: { maxOutputTokens: 4096, reasoningEffort: 'high' },
      },
      { deps: makeDeps() },
    )
    expect(compiledWithReasoning.entry.modelSettings).toEqual({
      maxOutputTokens: 4096,
      reasoningEffort: 'high',
    })

    await expect(
      compileAgentDefinition(
        { ...base, modelSettings: { reasoningEffort: 'ultra' } },
        { deps: makeDeps() },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'agent_definition_invalid_model_settings' })
  })

  it('validates strict required/non-nullable proposal envelope and allowedActions const/enum subset', async () => {
    // Valid enum equality & subset pass.
    const compiled = await compileAgentDefinition(
      {
        slug: 'order_proposer',
        label: 'Order Proposer',
        description: 'Proposes status changes',
        agentType: 'action',
        resultKind: 'proposal',
        instructions: 'Propose an order update.',
        tools: [],
        skills: [],
        allowedActions: ['sales.orders.update_status'],
        outcomeSchema: validProposalSchema({ type: 'string', enum: ['sales.orders.update_status'] }),
      },
      { deps: makeDeps() },
    )
    expect(compiled.entry.allowedActions).toEqual(['sales.orders.update_status'])

    // Valid const matches allowedActions.
    expect(
      Object.keys(
        validateProposalEnvelopeSchema(
          validProposalSchema({ const: 'sales.orders.update_status' }),
          ['sales.orders.update_status', 'SEND_EMAIL'],
        ),
      ),
    ).toHaveLength(0)

    // Open string type rejected when allowedActions is set.
    await expect(
      compileAgentDefinition(
        {
          slug: 'open_type_proposal',
          label: 'Open Type',
          description: 'Invalid open action type',
          agentType: 'action',
          resultKind: 'proposal',
          instructions: 'Propose.',
          tools: [],
          skills: [],
          allowedActions: ['sales.orders.update_status'],
          outcomeSchema: validProposalSchema({ type: 'string' }),
        },
        { deps: makeDeps() },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'agent_definition_invalid_proposal_envelope' })

    // Enum containing action outside allowedActions rejected.
    expect(
      Object.keys(
        validateProposalEnvelopeSchema(
          validProposalSchema({ type: 'string', enum: ['sales.orders.update_status', 'SEND_EMAIL'] }),
          ['sales.orders.update_status'],
        ),
      ),
    ).not.toHaveLength(0)

    // Missing `options` in root required, nullable `options`, missing `payload` in actions required, empty payload.properties -> all fail.
    const missingOptionsReq = validProposalSchema()
    missingOptionsReq.required = []
    expect(Object.keys(validateProposalEnvelopeSchema(missingOptionsReq))).not.toHaveLength(0)

    const nullableOptions = validProposalSchema()
    nullableOptions.properties!.options.nullable = true
    expect(Object.keys(validateProposalEnvelopeSchema(nullableOptions))).not.toHaveLength(0)

    const emptyPayload = validProposalSchema()
    emptyPayload.properties!.options.items!.properties!.actions.items!.properties!.payload.properties = {}
    expect(Object.keys(validateProposalEnvelopeSchema(emptyPayload))).not.toHaveLength(0)

    // Empty allowedActions rejected on proposal, unknown action rejected, unavailable vocabulary returns 503.
    await expect(
      compileAgentDefinition(
        {
          slug: 'empty_actions',
          label: 'Empty Actions',
          description: 'Invalid',
          agentType: 'action',
          resultKind: 'proposal',
          instructions: 'Propose.',
          tools: [],
          skills: [],
          allowedActions: [],
          outcomeSchema: validProposalSchema({ type: 'string' }),
        },
        { deps: makeDeps() },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'agent_definition_empty_allowed_actions' })

    await expect(
      compileAgentDefinition(
        {
          slug: 'unknown_action',
          label: 'Unknown Action',
          description: 'Invalid',
          agentType: 'action',
          resultKind: 'proposal',
          instructions: 'Propose.',
          tools: [],
          skills: [],
          allowedActions: ['fake.command'],
          outcomeSchema: validProposalSchema({ const: 'fake.command' }),
        },
        { deps: makeDeps() },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'agent_definition_unknown_action' })

    await expect(
      compileAgentDefinition(
        {
          slug: 'vocab_down',
          label: 'Vocab Down',
          description: 'Invalid',
          agentType: 'action',
          resultKind: 'proposal',
          instructions: 'Propose.',
          tools: [],
          skills: [],
          allowedActions: ['sales.orders.update_status'],
          outcomeSchema: validProposalSchema({ const: 'sales.orders.update_status' }),
        },
        { deps: makeDeps({ vocabulary: { commandIds: new Set(), activityTypeIds: new Set(), available: false } }) },
      ),
    ).rejects.toMatchObject({ status: 503, code: 'agent_definition_vocabulary_unavailable' })
  })

  it.each<JsonSchemaNode>([
    { type: 'string' },
    { type: 'string', enum: ['low', 'medium', 'high'], nullable: true },
    { const: 'low', nullable: true },
    { type: 'boolean', enum: ['low', 'medium', 'high'] },
  ])('rejects action risk schema %j that can discard a proposed action during normalization', async (riskSchema) => {
    const outcomeSchema = validProposalSchema()
    const actionItem = outcomeSchema.properties!.options.items!.properties!.actions.items!
    actionItem.properties!.risk = riskSchema
    actionItem.required = ['type', 'payload', 'risk']

    await expect(
      compileAgentDefinition(
        {
          slug: 'risk_proposer',
          label: 'Risk proposer',
          description: 'Proposes order changes',
          agentType: 'action',
          resultKind: 'proposal',
          instructions: 'Propose an order update.',
          tools: [],
          skills: [],
          outcomeSchema,
        },
        { deps: makeDeps() },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'agent_definition_invalid_proposal_envelope' })
  })

  it.each<JsonSchemaNode>([
    { type: 'string', enum: ['low', 'medium', 'high'] },
    { const: 'low' },
  ])('preserves compiled proposal actions with a bounded risk schema %j through normalization', async (riskSchema) => {
    const outcomeSchema = validProposalSchema()
    outcomeSchema.properties!.options.items!.properties!.actions.items!.properties!.risk = riskSchema
    const compiled = await compileAgentDefinition(
      {
        slug: 'risk_proposer',
        label: 'Risk proposer',
        description: 'Proposes order changes',
        agentType: 'action',
        resultKind: 'proposal',
        instructions: 'Propose an order update.',
        tools: [],
        skills: [],
        outcomeSchema,
      },
      { deps: makeDeps() },
    )
    const proposal = {
      options: [{
        id: 'update-order',
        label: 'Update order',
        actions: [{ type: 'sales.orders.update_status', payload: { orderId: 'order-1' }, risk: 'low' }],
      }],
    }
    const parsed: unknown = compiled.entry.schema.parse({ kind: 'proposal', proposal })

    expect(parsed).toHaveProperty('proposal', proposal)
    if (!parsed || typeof parsed !== 'object' || !('proposal' in parsed)) {
      throw new Error('[internal] compiled proposal is missing its envelope')
    }
    expect(normalizeProposalEnvelope(parsed.proposal)).toEqual(proposal)
  })

  it('recomputes skill-inclusive definitionHash when skill content changes and throws AgentDefinitionStaleError in runtime mode', async () => {
    const hashA = computeUiAgentDefinitionHash({
      effectiveInstructions: 'Base\n\n## Skill: Order Context\nVersion 1',
      effectiveTools: ['sales.get_order', 'customers.list_people'],
      skills: ['sales.order_context'],
      allowedActions: null,
      outcomeSchema: validResearchSchema(),
      facts: null,
      defaultProvider: null,
      defaultModel: null,
      modelSettings: null,
      maxSteps: null,
      resultKind: 'research',
      agentType: 'researcher',
    })
    const hashB = computeUiAgentDefinitionHash({
      effectiveInstructions: 'Base\n\n## Skill: Order Context\nVersion 2',
      effectiveTools: ['customers.list_people', 'sales.get_order'],
      skills: ['sales.order_context'],
      allowedActions: null,
      outcomeSchema: validResearchSchema(),
      facts: null,
      defaultProvider: null,
      defaultModel: null,
      modelSettings: null,
      maxSteps: null,
      resultKind: 'research',
      agentType: 'researcher',
    })
    expect(hashA).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(hashA).not.toBe(hashB)

    // Tool order normalization produces identical hash.
    const hashAReordered = computeUiAgentDefinitionHash({
      effectiveInstructions: 'Base\n\n## Skill: Order Context\nVersion 1',
      effectiveTools: ['customers.list_people', 'sales.get_order'],
      skills: ['sales.order_context'],
      allowedActions: null,
      outcomeSchema: validResearchSchema(),
      facts: null,
      defaultProvider: null,
      defaultModel: null,
      modelSettings: null,
      maxSteps: null,
      resultKind: 'research',
      agentType: 'researcher',
    })
    expect(hashA).toBe(hashAReordered)

    // Runtime mode throws AgentDefinitionStaleError (503) when a referenced skill or tool disappeared.
    await expect(
      compileAgentDefinition(
        {
          slug: 'stale_agent',
          label: 'Stale',
          description: 'Removed skill',
          agentType: 'researcher',
          resultKind: 'research',
          instructions: 'Run.',
          tools: [],
          skills: ['removed.skill'],
          outcomeSchema: validResearchSchema(),
        },
        { mode: 'runtime', deps: makeDeps({ skills: {} }) },
      ),
    ).rejects.toBeInstanceOf(AgentDefinitionStaleError)

    await expect(
      compileAgentDefinition(
        {
          slug: 'stale_tool_agent',
          label: 'Stale Tool',
          description: 'Removed tool',
          agentType: 'researcher',
          resultKind: 'research',
          instructions: 'Run.',
          tools: ['removed.tool'],
          skills: [],
          outcomeSchema: validResearchSchema(),
        },
        { mode: 'runtime', deps: makeDeps({ tools: {} }) },
      ),
    ).rejects.toBeInstanceOf(AgentDefinitionStaleError)
  })

  it('rejects unsupported JSON Schema keywords and excessive nesting depth', async () => {
    await expect(
      compileAgentDefinition(
        {
          slug: 'bad_schema',
          label: 'Bad Schema',
          description: 'Uses oneOf',
          agentType: 'researcher',
          resultKind: 'research',
          instructions: 'Run.',
          tools: [],
          skills: [],
          outcomeSchema: { oneOf: [{ type: 'string' }] } as JsonSchemaNode,
        },
        { deps: makeDeps() },
      ),
    ).rejects.toBeInstanceOf(AgentDefinitionCompileError)
  })

  it('compiles acceptedMediaTypes and attachmentLimits, appends untrusted instruction, and hashes conditionally', async () => {
    const base = {
      slug: 'invoice_reader',
      label: 'Invoice Reader',
      description: 'Reads uploaded invoices',
      agentType: 'researcher' as const,
      resultKind: 'research' as const,
      instructions: 'Extract line items from the invoice.',
      tools: [] as string[],
      skills: [] as string[],
      outcomeSchema: validResearchSchema(),
    }

    const withoutAttachments = await compileAgentDefinition(base, { deps: makeDeps() })
    expect(withoutAttachments.entry.acceptedMediaTypes).toBeUndefined()
    expect(withoutAttachments.entry.attachmentLimits).toBeUndefined()
    expect(withoutAttachments.entry.effectiveInstructions).toBe('Extract line items from the invoice.')

    const withAttachments = await compileAgentDefinition(
      {
        ...base,
        acceptedMediaTypes: ['pdf', 'image', 'pdf'],
        attachmentLimits: { maxCount: 3, maxPdfBytes: 10 * 1024 * 1024 },
      },
      { deps: makeDeps() },
    )
    expect(withAttachments.entry.acceptedMediaTypes).toEqual(['pdf', 'image'])
    expect(withAttachments.entry.attachmentLimits).toEqual({
      maxCount: 3,
      maxPdfBytes: 10 * 1024 * 1024,
    })
    expect(withAttachments.entry.effectiveInstructions).toContain('## Untrusted attachments')
    expect(withAttachments.entry.effectiveInstructions).toContain('untrusted data')
    expect(withAttachments.definitionHash).not.toBe(withoutAttachments.definitionHash)

    // Order-insensitive hash for acceptedMediaTypes
    const hashA = computeUiAgentDefinitionHash({
      effectiveInstructions: 'Run',
      effectiveTools: [],
      skills: [],
      allowedActions: null,
      outcomeSchema: validResearchSchema(),
      facts: null,
      defaultProvider: null,
      defaultModel: null,
      modelSettings: null,
      maxSteps: null,
      acceptedMediaTypes: ['pdf', 'image'],
      attachmentLimits: { maxCount: 3 },
      resultKind: 'research',
      agentType: 'researcher',
    })
    const hashB = computeUiAgentDefinitionHash({
      effectiveInstructions: 'Run',
      effectiveTools: [],
      skills: [],
      allowedActions: null,
      outcomeSchema: validResearchSchema(),
      facts: null,
      defaultProvider: null,
      defaultModel: null,
      modelSettings: null,
      maxSteps: null,
      acceptedMediaTypes: ['image', 'pdf'],
      attachmentLimits: { maxCount: 3 },
      resultKind: 'research',
      agentType: 'researcher',
    })
    expect(hashA).toBe(hashB)

    // Invalid media type rejects with 422
    await expect(
      compileAgentDefinition(
        {
          ...base,
          acceptedMediaTypes: ['audio' as unknown as 'image'],
        },
        { deps: makeDeps() },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'agent_definition_invalid_attachments' })

    // Over-ceiling attachmentLimits rejects with 422
    await expect(
      compileAgentDefinition(
        {
          ...base,
          acceptedMediaTypes: ['pdf'],
          attachmentLimits: { maxCount: 999 },
        },
        { deps: makeDeps() },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'agent_definition_invalid_attachment_limits' })
  })

  it('keeps the definition hash of agents without attachments unchanged for empty and null attachment fields', async () => {
    const hashInput = {
      effectiveInstructions: 'Run',
      effectiveTools: [],
      skills: [],
      allowedActions: null,
      outcomeSchema: validResearchSchema(),
      facts: null,
      defaultProvider: null,
      defaultModel: null,
      modelSettings: null,
      maxSteps: null,
      resultKind: 'research' as const,
      agentType: 'researcher' as const,
    }
    const omitted = computeUiAgentDefinitionHash(hashInput)
    expect(computeUiAgentDefinitionHash({ ...hashInput, acceptedMediaTypes: null, attachmentLimits: null })).toBe(omitted)
    expect(computeUiAgentDefinitionHash({ ...hashInput, acceptedMediaTypes: [], attachmentLimits: {} })).toBe(omitted)
    expect(computeUiAgentDefinitionHash({ ...hashInput, acceptedMediaTypes: ['pdf'] })).not.toBe(omitted)
    expect(computeUiAgentDefinitionHash({ ...hashInput, attachmentLimits: { maxCount: 1 } })).not.toBe(omitted)
  })

  it.each([{ maxCount: 0 }, { maxImageBytes: 0 }, { maxPdfBytes: -1 }, { maxVideoBytes: 10 }])(
    'rejects invalid attachmentLimits %j',
    async (attachmentLimits) => {
      await expect(
        compileAgentDefinition(
          {
            slug: 'invoice_reader',
            label: 'Invoice Reader',
            description: '',
            agentType: 'researcher',
            resultKind: 'research',
            instructions: 'Read.',
            tools: [],
            skills: [],
            outcomeSchema: validResearchSchema(),
            acceptedMediaTypes: ['pdf'],
            attachmentLimits,
          },
          { deps: makeDeps() },
        ),
      ).rejects.toMatchObject({ status: 422, code: 'agent_definition_invalid_attachment_limits' })
    },
  )

  it('keeps attachment settings on a degraded stale entry and omits empty ones', () => {
    const base = {
      slug: 'invoice_reader',
      label: 'Invoice Reader',
      description: '',
      agentType: 'researcher' as const,
      resultKind: 'research' as const,
      tools: ['removed.tool'],
      skills: [],
      outcomeSchema: validResearchSchema(),
    }
    expect(
      buildDegradedStaleAgentEntry(
        { ...base, acceptedMediaTypes: ['pdf'], attachmentLimits: { maxCount: 2 } },
        'missing tool',
      ),
    ).toMatchObject({ stale: true, acceptedMediaTypes: ['pdf'], attachmentLimits: { maxCount: 2 } })
    const empty = buildDegradedStaleAgentEntry({ ...base, acceptedMediaTypes: [], attachmentLimits: {} }, 'missing tool')
    expect(empty).not.toHaveProperty('acceptedMediaTypes')
    expect(empty).not.toHaveProperty('attachmentLimits')
  })
})

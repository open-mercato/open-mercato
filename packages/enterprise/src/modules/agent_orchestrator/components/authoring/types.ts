import type { AgentType } from '../../data/validators'
import type { AgentFactView } from '../types'

export type AuthoringLifecycle = 'draft' | 'published' | 'archived'
export type AuthoringResultKind = 'research' | 'proposal'

export interface AgentDefinitionRecordDto {
  id: string
  agentId: string
  slug: string
  version: number
  lifecycle: AuthoringLifecycle
  definitionHash: string
  label: string
  description: string
  agentType: AgentType
  resultKind: AuthoringResultKind
  instructions: string
  tools: string[]
  skills: string[]
  allowedActions: string[] | null
  facts: AgentFactView[] | null
  outcomeSchema: Record<string, unknown>
  defaultProvider: string | null
  defaultModel: string | null
  modelSettings: Record<string, unknown> | null
  maxSteps: number | null
  sampleInput: unknown | null
  requiredFeatures: string[]
  publishedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface AgentDefinitionSummaryDto {
  agentId: string
  slug: string
  label: string
  description: string
  agentType: AgentType
  resultKind: AuthoringResultKind
  publishedVersion: number | null
  draftVersion: number | null
  status: 'draft' | 'published' | 'published_with_draft' | 'archived'
  updatedAt: string
}

export interface AgentDefinitionDetailDto {
  agentId: string
  published: AgentDefinitionRecordDto | null
  draft: AgentDefinitionRecordDto | null
  latestArchived: AgentDefinitionRecordDto | null
  versions: Array<{
    version: number
    lifecycle: AuthoringLifecycle
    definitionHash: string
    publishedAt: string | null
    updatedAt: string
  }>
}

export interface CatalogToolItem {
  id: string
  moduleId: string
  label: string
  description: string
  requiredFeatures: string[]
}

export interface CatalogSkillItem {
  id: string
  label: string
  description: string
  tools: string[]
}

export interface CatalogAllowedActionItem {
  id: string
  kind: 'command' | 'activity'
  label: string
  risk: 'low' | 'medium' | 'high' | null
}

export interface CatalogProviderItem {
  id: string
  label: string
  defaultModel?: string | null
  models: Array<{ id: string; label: string }>
}

export interface ResolvedModelDefaultDto {
  providerId: string
  modelId: string
  source: string
}

export interface AuthoringCatalogDto {
  tools: CatalogToolItem[]
  skills: CatalogSkillItem[]
  allowedActions: CatalogAllowedActionItem[]
  providers: CatalogProviderItem[]
  resolvedDefault?: ResolvedModelDefaultDto | null
}

export type VisualFieldType = 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object'

export interface VisualFieldRow {
  id: string
  name: string
  type: VisualFieldType
  required: boolean
  nullable: boolean
  description?: string
  enumValues?: string
  minimum?: string
  maximum?: string
  itemType?: 'string' | 'number' | 'integer' | 'boolean'
  children?: VisualFieldRow[]
}

export interface AgentDefinitionFormState {
  slug: string
  label: string
  description: string
  agentType: AgentType
  resultKind: AuthoringResultKind
  instructions: string
  tools: string[]
  skills: string[]
  allowedActions: string[]
  facts: AgentFactView[]
  outcomeSchema: Record<string, unknown>
  outcomeSchemaText: string
  defaultProvider: string | null
  defaultModel: string | null
  temperature: string
  maxOutputTokens: string
  savedModelSettings: Record<string, unknown>
  maxSteps: string
  sampleInputText: string
  requiredFeaturesText: string
}

export function defaultResearchSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      summary: { type: 'string', description: 'Short summary of findings' },
    },
    required: ['summary'],
    additionalProperties: false,
  }
}

export function buildManagedProposalSchema(
  payloadSchema: Record<string, unknown>,
  allowedActions: readonly string[],
): Record<string, unknown> {
  const typeProperty: Record<string, unknown> =
    allowedActions.length === 1
      ? { type: 'string', const: allowedActions[0] }
      : allowedActions.length > 1
        ? { type: 'string', enum: [...allowedActions] }
        : { type: 'string' }

  const safePayload =
    payloadSchema &&
    payloadSchema.type === 'object' &&
    payloadSchema.properties &&
    typeof payloadSchema.properties === 'object' &&
    Object.keys(payloadSchema.properties as Record<string, unknown>).length > 0
      ? payloadSchema
      : {
          type: 'object',
          properties: {
            note: { type: 'string', description: 'Action details' },
          },
          required: ['note'],
          additionalProperties: false,
        }

  return {
    type: 'object',
    properties: {
      rationale: { type: 'string' },
      options: {
        type: 'array',
        minItems: 1,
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
                  type: typeProperty,
                  payload: safePayload,
                  risk: { type: 'string', enum: ['low', 'medium', 'high'] },
                },
                required: ['type', 'payload'],
                additionalProperties: false,
              },
            },
          },
          required: ['actions'],
          additionalProperties: false,
        },
      },
    },
    required: ['options'],
    additionalProperties: false,
  }
}

export function recordToForm(record: AgentDefinitionRecordDto): AgentDefinitionFormState {
  const ms = (record.modelSettings ?? {}) as Record<string, unknown>
  return {
    slug: record.slug,
    label: record.label,
    description: record.description,
    agentType: record.agentType,
    resultKind: record.resultKind,
    instructions: record.instructions,
    tools: [...record.tools],
    skills: [...record.skills],
    allowedActions: record.allowedActions ? [...record.allowedActions] : [],
    facts: record.facts ? [...record.facts] : [],
    outcomeSchema: record.outcomeSchema,
    outcomeSchemaText: JSON.stringify(record.outcomeSchema, null, 2),
    defaultProvider: record.defaultProvider,
    defaultModel: record.defaultModel,
    temperature: typeof ms.temperature === 'number' ? String(ms.temperature) : '',
    maxOutputTokens: typeof ms.maxOutputTokens === 'number' ? String(ms.maxOutputTokens) : '',
    savedModelSettings: { ...ms },
    maxSteps: record.maxSteps != null ? String(record.maxSteps) : '',
    sampleInputText: record.sampleInput != null ? JSON.stringify(record.sampleInput, null, 2) : '',
    requiredFeaturesText: record.requiredFeatures.join(', '),
  }
}

export function initialCreateForm(): AgentDefinitionFormState {
  return {
    slug: '',
    label: '',
    description: '',
    agentType: 'researcher',
    resultKind: 'research',
    instructions: '',
    tools: [],
    skills: [],
    allowedActions: [],
    facts: [],
    outcomeSchema: defaultResearchSchema(),
    outcomeSchemaText: JSON.stringify(defaultResearchSchema(), null, 2),
    defaultProvider: null,
    defaultModel: null,
    temperature: '',
    maxOutputTokens: '',
    savedModelSettings: {},
    maxSteps: '',
    sampleInputText: '',
    requiredFeaturesText: 'agent_orchestrator.agents.run',
  }
}

export function serializeEditorPayload(
  mode: 'create' | 'edit',
  form: AgentDefinitionFormState,
  parsedSample: unknown,
): Record<string, unknown> {
  const modelSettings: Record<string, unknown> = { ...form.savedModelSettings }
  if (form.temperature.trim() !== '') modelSettings.temperature = Number(form.temperature)
  else delete modelSettings.temperature
  if (form.maxOutputTokens.trim() !== '') modelSettings.maxOutputTokens = Number(form.maxOutputTokens)
  else delete modelSettings.maxOutputTokens
  const facts = form.facts.filter((f) => f.label.trim() && f.path.trim())
  const requiredFeatures = form.requiredFeaturesText.split(',').map((f) => f.trim()).filter(Boolean)
  return {
    ...(mode === 'create' ? { slug: form.slug.trim() } : {}),
    label: form.label.trim(),
    description: form.description.trim(),
    agentType: form.agentType,
    resultKind: form.resultKind,
    instructions: form.instructions,
    tools: form.tools,
    skills: form.skills,
    allowedActions: form.resultKind === 'proposal' && form.allowedActions.length > 0 ? form.allowedActions : null,
    facts: facts.length > 0 ? facts : null,
    outcomeSchema: form.outcomeSchema,
    defaultProvider: form.defaultProvider,
    defaultModel: form.defaultProvider ? form.defaultModel : null,
    modelSettings: Object.keys(modelSettings).length > 0 ? modelSettings : null,
    maxSteps: form.maxSteps.trim() !== '' ? Number(form.maxSteps) : null,
    sampleInput: parsedSample,
    requiredFeatures: requiredFeatures.length > 0 ? requiredFeatures : ['agent_orchestrator.agents.run'],
  }
}

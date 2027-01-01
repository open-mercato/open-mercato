import type { AiAgentAcceptedMediaType } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-agent-definition'
import type { AiAgentReasoningEffort } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-call-contract'
import type { MoneySnapshot } from '@open-mercato/shared/lib/money'
import type { LlmInputModality } from '@open-mercato/shared/lib/ai/llm-provider'
import type { AgentType } from '../../data/validators'
import type { AgentAttachmentLimits } from '../../lib/sdk/defineAgent'
import type { EffectiveAttachmentLimits } from '../../lib/runtime/nativeAttachmentResolver'
import type { AgentFactView } from '../types'
import {
  buildManagedProposalSchema,
  defaultResearchSchema,
} from '../../lib/authoring/outcomeSchemaBuilders'

export { buildManagedProposalSchema, defaultResearchSchema }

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
  acceptedMediaTypes?: AiAgentAcceptedMediaType[] | null
  attachmentLimits?: AgentAttachmentLimits | null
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
  estimatedTokens?: number
}

export interface CatalogSkillItem {
  id: string
  label: string
  description: string
  tools: string[]
  estimatedTokens?: number
}

export interface CatalogAllowedActionItem {
  id: string
  kind: 'command' | 'activity'
  label: string
  risk: 'low' | 'medium' | 'high' | null
}

export interface CatalogModelPricingDto {
  inputPerMillionUsd: MoneySnapshot
  outputPerMillionUsd: MoneySnapshot
}

export interface CatalogModelItem {
  id: string
  label: string
  tags?: string[]
  inputModalities?: LlmInputModality[]
  pricing?: CatalogModelPricingDto | null
}

export interface CatalogProviderItem {
  id: string
  label: string
  defaultModel?: string | null
  models: CatalogModelItem[]
}

export interface CatalogFeatureItem {
  id: string
  title: string
  module: string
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
  availableFeatures?: CatalogFeatureItem[]
  attachmentLimits?: {
    defaults: EffectiveAttachmentLimits
    ceilings: EffectiveAttachmentLimits
  }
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
  actionScopeMode: 'all' | 'selected'
  allowedActions: string[]
  facts: AgentFactView[]
  outcomeSchema: Record<string, unknown>
  outcomeSchemaText: string
  defaultProvider: string | null
  defaultModel: string | null
  temperature: string
  maxOutputTokens: string
  reasoningEffort: '' | AiAgentReasoningEffort
  topP: string
  topK: string
  seed: string
  presencePenalty: string
  frequencyPenalty: string
  savedModelSettings: Record<string, unknown>
  maxSteps: string
  sampleInputText: string
  requiredFeaturesText: string
  acceptedMediaTypes: AiAgentAcceptedMediaType[]
  attachmentMaxCount: string
  attachmentMaxImageMb: string
  attachmentMaxPdfMb: string
  attachmentMaxTextKb: string
  attachmentMaxTextChars: string
  attachmentMaxTotalMb: string
}

export const BYTES_PER_KIB = 1024
export const BYTES_PER_MIB = 1024 * 1024

export function formatScaledBytes(bytes: number | undefined, unit: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return ''
  return String(Number((bytes / unit).toFixed(7)))
}

function parseScaledBytes(raw: string, unit: number): number | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const num = Number(trimmed)
  if (!Number.isFinite(num)) return undefined
  return Math.round(num * unit)
}

function parseOptionalInt(raw: string): number | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const num = Number(trimmed)
  if (!Number.isFinite(num)) return undefined
  return Math.round(num)
}

function parseOptionalNumber(raw: string): number | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const num = Number(trimmed)
  return Number.isFinite(num) ? num : undefined
}

const VALID_REASONING_EFFORTS = new Set<string>(['none', 'low', 'medium', 'high'])

export function recordToForm(record: AgentDefinitionRecordDto): AgentDefinitionFormState {
  const ms = (record.modelSettings ?? {}) as Record<string, unknown>
  const limits = record.attachmentLimits ?? {}
  const rawEffort = typeof ms.reasoningEffort === 'string' && VALID_REASONING_EFFORTS.has(ms.reasoningEffort)
    ? (ms.reasoningEffort as AiAgentReasoningEffort)
    : ''
  return {
    slug: record.slug,
    label: record.label,
    description: record.description,
    agentType: record.agentType,
    resultKind: record.resultKind,
    instructions: record.instructions,
    tools: [...record.tools],
    skills: [...record.skills],
    actionScopeMode:
      record.resultKind === 'proposal' && (!record.allowedActions || record.allowedActions.length === 0)
        ? 'all'
        : 'selected',
    allowedActions: record.allowedActions ? [...record.allowedActions] : [],
    facts: record.facts ? [...record.facts] : [],
    outcomeSchema: record.outcomeSchema,
    outcomeSchemaText: JSON.stringify(record.outcomeSchema, null, 2),
    defaultProvider: record.defaultProvider,
    defaultModel: record.defaultModel,
    temperature: typeof ms.temperature === 'number' ? String(ms.temperature) : '',
    maxOutputTokens: typeof ms.maxOutputTokens === 'number' ? String(ms.maxOutputTokens) : '',
    reasoningEffort: rawEffort,
    topP: typeof ms.topP === 'number' ? String(ms.topP) : '',
    topK: typeof ms.topK === 'number' ? String(ms.topK) : '',
    seed: typeof ms.seed === 'number' ? String(ms.seed) : '',
    presencePenalty: typeof ms.presencePenalty === 'number' ? String(ms.presencePenalty) : '',
    frequencyPenalty: typeof ms.frequencyPenalty === 'number' ? String(ms.frequencyPenalty) : '',
    savedModelSettings: { ...ms },
    maxSteps: record.maxSteps != null ? String(record.maxSteps) : '',
    sampleInputText: record.sampleInput != null ? JSON.stringify(record.sampleInput, null, 2) : '',
    requiredFeaturesText: record.requiredFeatures.join(', '),
    acceptedMediaTypes: Array.isArray(record.acceptedMediaTypes) ? [...record.acceptedMediaTypes] : [],
    attachmentMaxCount: typeof limits.maxCount === 'number' ? String(limits.maxCount) : '',
    attachmentMaxImageMb: formatScaledBytes(limits.maxImageBytes, BYTES_PER_MIB),
    attachmentMaxPdfMb: formatScaledBytes(limits.maxPdfBytes, BYTES_PER_MIB),
    attachmentMaxTextKb: formatScaledBytes(limits.maxTextBytes, BYTES_PER_KIB),
    attachmentMaxTextChars: typeof limits.maxTextChars === 'number' ? String(limits.maxTextChars) : '',
    attachmentMaxTotalMb: formatScaledBytes(limits.maxTotalBytes, BYTES_PER_MIB),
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
    actionScopeMode: 'selected',
    allowedActions: [],
    facts: [],
    outcomeSchema: defaultResearchSchema(),
    outcomeSchemaText: JSON.stringify(defaultResearchSchema(), null, 2),
    defaultProvider: null,
    defaultModel: null,
    temperature: '',
    maxOutputTokens: '',
    reasoningEffort: '',
    topP: '',
    topK: '',
    seed: '',
    presencePenalty: '',
    frequencyPenalty: '',
    savedModelSettings: {},
    maxSteps: '',
    sampleInputText: '',
    requiredFeaturesText: 'agent_orchestrator.agents.run',
    acceptedMediaTypes: [],
    attachmentMaxCount: '',
    attachmentMaxImageMb: '',
    attachmentMaxPdfMb: '',
    attachmentMaxTextKb: '',
    attachmentMaxTextChars: '',
    attachmentMaxTotalMb: '',
  }
}

export function serializeEditorPayload(
  mode: 'create' | 'edit',
  form: AgentDefinitionFormState,
  parsedSample: unknown,
): Record<string, unknown> {
  const modelSettings: Record<string, unknown> = { ...form.savedModelSettings }
  const setOrDelete = (key: string, value: number | string | undefined) => {
    if (value !== undefined && value !== '') modelSettings[key] = value
    else delete modelSettings[key]
  }
  setOrDelete('temperature', parseOptionalNumber(form.temperature))
  setOrDelete('maxOutputTokens', parseOptionalInt(form.maxOutputTokens))
  setOrDelete('reasoningEffort', form.reasoningEffort || undefined)
  setOrDelete('topP', parseOptionalNumber(form.topP))
  setOrDelete('topK', parseOptionalInt(form.topK))
  setOrDelete('seed', parseOptionalInt(form.seed))
  setOrDelete('presencePenalty', parseOptionalNumber(form.presencePenalty))
  setOrDelete('frequencyPenalty', parseOptionalNumber(form.frequencyPenalty))

  const attachmentLimits: AgentAttachmentLimits = {}
  const maxCount = parseOptionalInt(form.attachmentMaxCount)
  const acceptsImage = form.acceptedMediaTypes.includes('image')
  const acceptsPdf = form.acceptedMediaTypes.includes('pdf')
  const acceptsText = form.acceptedMediaTypes.includes('file')
  const maxImageBytes = acceptsImage ? parseScaledBytes(form.attachmentMaxImageMb, BYTES_PER_MIB) : undefined
  const maxPdfBytes = acceptsPdf ? parseScaledBytes(form.attachmentMaxPdfMb, BYTES_PER_MIB) : undefined
  const maxTextBytes = acceptsText ? parseScaledBytes(form.attachmentMaxTextKb, BYTES_PER_KIB) : undefined
  const maxTextChars = acceptsText ? parseOptionalInt(form.attachmentMaxTextChars) : undefined
  const maxTotalBytes = parseScaledBytes(form.attachmentMaxTotalMb, BYTES_PER_MIB)
  if (maxCount !== undefined) attachmentLimits.maxCount = maxCount
  if (maxImageBytes !== undefined) attachmentLimits.maxImageBytes = maxImageBytes
  if (maxPdfBytes !== undefined) attachmentLimits.maxPdfBytes = maxPdfBytes
  if (maxTextBytes !== undefined) attachmentLimits.maxTextBytes = maxTextBytes
  if (maxTextChars !== undefined) attachmentLimits.maxTextChars = maxTextChars
  if (maxTotalBytes !== undefined) attachmentLimits.maxTotalBytes = maxTotalBytes

  const facts = form.facts.filter((f) => f.label.trim() && f.path.trim())
  const requiredFeatures = form.requiredFeaturesText.split(',').map((f) => f.trim()).filter(Boolean)
  const hasAttachments = form.acceptedMediaTypes.length > 0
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
    acceptedMediaTypes: hasAttachments ? [...form.acceptedMediaTypes] : null,
    attachmentLimits: hasAttachments && Object.keys(attachmentLimits).length > 0 ? attachmentLimits : null,
  }
}

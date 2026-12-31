import { createHash } from 'node:crypto'
import { z } from 'zod'
import { canonicalJsonStringify } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-definition-hash'
import {
  aiAgentHttpCallSettingsSchema,
  type AiAgentHttpCallSettings,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-call-contract'
import type { AiToolDefinition } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'
import {
  agentDefinitionAttachmentLimitsSchema,
  agentFactSchema,
  agentTypeSchema,
  normalizeAgentRequiredFeatures,
  type AgentType,
} from '../../data/validators'
import type { AiAgentAcceptedMediaType } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-agent-definition'
import type { AgentDefinitionResultKind } from '../../data/entities'
import { CUSTOM_AGENT_ID_PREFIX } from './agentDefinitionSource'
import {
  ACCEPTED_MEDIA_TYPES,
  DELEGATE_TOOL_ID,
  FILE_AGENT_LOAD_SKILL_TOOL_ID,
  FILE_AGENT_RUN_SKILL_SCRIPT_TOOL_ID,
  UNTRUSTED_ATTACHMENT_INSTRUCTION,
  type AgentAttachmentLimits,
  type AgentFact,
  type AgentRegistryEntry,
} from './defineAgent'
import { ensureSkillsLoaded, getSkillEntry, type SkillRegistryEntry } from './defineSkill'
import { attachStrictModelSchema } from './fileAgentNative'
import {
  compileOutcome,
  jsonSchemaToZod,
  UnsupportedOutcomeSchemaError,
  type JsonSchemaNode,
} from './outcomeSchema'
import { loadActionVocabulary, narrowAllowedActions, type ActionVocabulary } from '../runtime/actionVocabulary'
import {
  AGENT_DEFINITION_STALE_CODE,
  AgentDefinitionStaleError,
  isAgentDefinitionStaleError,
} from '../runtime/errors'
import { DEFINITION_HASH_PREFIX } from '../trace/definitionHash'
import {
  AUTHOR_INSPECT_CATALOG_TOOL_ID,
  AUTHOR_PROPOSE_DRAFT_TOOL_ID,
} from '../authoring/authoringConstants'

export { AGENT_DEFINITION_STALE_CODE, AgentDefinitionStaleError, isAgentDefinitionStaleError }

/**
 * Max 57 chars so canonical `custom.<slug>` is <= 64 chars and
 * `agentId.replace(/\W+/g, '_')` stays within OpenAI's 64-char `json_schema.name` limit.
 */
export const AGENT_DEFINITION_SLUG_REGEX = /^[a-z][a-z0-9_-]{1,56}$/
export const AGENT_DEFINITION_MAX_SLUG_LENGTH = 57
export const AGENT_DEFINITION_MAX_INSTRUCTIONS_CHARS = 32_768
export const AGENT_DEFINITION_MAX_SAMPLE_INPUT_BYTES = 32 * 1024
export const AGENT_DEFINITION_MAX_OUTCOME_SCHEMA_BYTES = 64 * 1024
export const AGENT_DEFINITION_MAX_OUTCOME_SCHEMA_DEPTH = 8
export const AGENT_DEFINITION_MAX_TOOLS = 50
export const AGENT_DEFINITION_MAX_SKILLS = 20
export const AGENT_DEFINITION_MAX_FACTS = 30
export const AGENT_DEFINITION_MAX_ALLOWED_ACTIONS = 50
export const AGENT_DEFINITION_MAX_REQUIRED_FEATURES = 20
export const AGENT_DEFINITION_MIN_STEPS = 1
export const AGENT_DEFINITION_MAX_STEPS = 25
export const AGENT_DEFINITION_DEFAULT_REQUIRED_FEATURE = 'agent_orchestrator.agents.run'

/**
 * Internal Agent Orchestrator harness tools that UI-defined agents may never
 * attach (preserving deferred sub-agent scope and preventing draft dry-runs
 * from invoking runtime proposals through internal delegation/outcome tools).
 */
export const INTERNAL_AO_TOOL_IDS = [
  DELEGATE_TOOL_ID,
  'agent_orchestrator.submit_outcome',
  FILE_AGENT_LOAD_SKILL_TOOL_ID,
  FILE_AGENT_RUN_SKILL_SCRIPT_TOOL_ID,
  AUTHOR_INSPECT_CATALOG_TOOL_ID,
  AUTHOR_PROPOSE_DRAFT_TOOL_ID,
] as const

const INTERNAL_AO_TOOL_SET: ReadonlySet<string> = new Set(INTERNAL_AO_TOOL_IDS)
const ALLOWED_RISK_TIERS: ReadonlySet<string> = new Set(['low', 'medium', 'high'])

export class AgentDefinitionCompileError extends Error {
  readonly status: number
  readonly code: string
  readonly fieldErrors?: Record<string, string[]>

  constructor(
    status: number,
    code: string,
    message: string,
    fieldErrors?: Record<string, string[]>,
  ) {
    super(`[internal] ${code}: ${message}`)
    this.name = 'AgentDefinitionCompileError'
    this.status = status
    this.code = code
    if (fieldErrors && Object.keys(fieldErrors).length > 0) {
      this.fieldErrors = fieldErrors
    }
  }
}

export type CompileToolLike = Pick<AiToolDefinition, 'name' | 'isMutation' | 'requiredFeatures' | 'agentRef'>

export interface CompileAgentDefinitionDeps {
  getTool?: (toolId: string) => CompileToolLike | undefined
  getSkill?: (skillId: string) => SkillRegistryEntry | undefined
  loadVocabulary?: () => Promise<ActionVocabulary>
}

export interface AgentDefinitionCompileInput {
  slug: string
  agentId?: string
  version?: number
  definitionHash?: string | null
  label: string
  description: string
  agentType: AgentType | string
  resultKind: AgentDefinitionResultKind | string
  instructions?: string
  tools: readonly string[]
  skills: readonly string[]
  allowedActions?: readonly string[] | null
  facts?: readonly unknown[] | null
  outcomeSchema: JsonSchemaNode | Record<string, unknown>
  defaultProvider?: string | null
  defaultModel?: string | null
  modelSettings?: Record<string, unknown> | AiAgentHttpCallSettings | null
  maxSteps?: number | null
  sampleInput?: unknown
  requiredFeatures?: readonly string[] | null
  acceptedMediaTypes?: readonly string[] | null
  attachmentLimits?: AgentAttachmentLimits | Record<string, unknown> | null
}

export interface CompileAgentDefinitionOptions {
  /**
   * `'authoring'` (default): returns typed 422 / 503 `AgentDefinitionCompileError`
   * suitable for save/publish validation.
   * `'runtime'`: throws `AgentDefinitionStaleError` (503) when a persisted row
   * references a removed, mutated, or forbidden tool/skill.
   */
  mode?: 'authoring' | 'runtime'
  /**
   * When `false`, skips sensitive fields (`instructions`, `sampleInput`) so
   * metadata-only cache reads never require decryption. Defaults to `true`.
   */
  includeSensitive?: boolean
  /** Optional dependency overrides for unit testing. */
  deps?: CompileAgentDefinitionDeps
}

export interface CompiledAgentDefinition {
  entry: AgentRegistryEntry
  definitionHash: string
  effectiveInstructions: string
  effectiveTools: string[]
  resolvedSkills: SkillRegistryEntry[]
  resolvedTools: CompileToolLike[]
  narrowedAllowedActions?: string[]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function compareCodePoints(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function addFieldError(errors: Record<string, string[]>, path: string, message: string): void {
  if (!errors[path]) errors[path] = []
  errors[path].push(message)
}

function measureJsonSchemaDepth(node: unknown, currentDepth = 1): number {
  if (!isPlainObject(node)) return currentDepth
  let maxDepth = currentDepth
  if (isPlainObject(node.properties)) {
    for (const child of Object.values(node.properties)) {
      const childDepth = measureJsonSchemaDepth(child, currentDepth + 1)
      if (childDepth > maxDepth) maxDepth = childDepth
    }
  }
  if (node.items !== undefined) {
    const itemsDepth = measureJsonSchemaDepth(node.items, currentDepth + 1)
    if (itemsDepth > maxDepth) maxDepth = itemsDepth
  }
  return maxDepth
}

function measureSerializedBytes(value: unknown): number | null {
  try {
    const serialized = JSON.stringify(value)
    if (serialized === undefined) return 0
    return Buffer.byteLength(serialized, 'utf8')
  } catch {
    return null
  }
}

/**
 * Validates that a `proposal` agent's `outcomeSchema` conforms to the required,
 * non-nullable `{ options[], rationale? }` envelope enforced by `shapeResult`
 * and `proposalOptionSchema` / `proposedActionSchema`.
 *
 * Returns a map of field path -> error messages (empty when valid).
 */
export function validateProposalEnvelopeSchema(
  schema: JsonSchemaNode,
  allowedActions?: readonly string[] | null,
): Record<string, string[]> {
  const errors: Record<string, string[]> = {}
  const rootPath = 'outcomeSchema'

  if (!isPlainObject(schema) || schema.type !== 'object' || schema.nullable === true) {
    addFieldError(errors, rootPath, 'Proposal outcomeSchema root must be a non-nullable object')
    return errors
  }

  const rootRequired = new Set(Array.isArray(schema.required) ? schema.required : [])
  const rootProps = isPlainObject(schema.properties) ? (schema.properties as Record<string, JsonSchemaNode>) : {}

  if (!rootRequired.has('options')) {
    addFieldError(errors, `${rootPath}.required`, 'Proposal outcomeSchema must require "options"')
  }

  if (rootProps.rationale !== undefined) {
    if (!isPlainObject(rootProps.rationale) || rootProps.rationale.type !== 'string') {
      addFieldError(errors, `${rootPath}.properties.rationale`, 'Optional root "rationale" must have type "string"')
    }
  }

  const optionsPath = `${rootPath}.properties.options`
  const optionsNode = rootProps.options
  if (!isPlainObject(optionsNode) || optionsNode.type !== 'array' || optionsNode.nullable === true) {
    addFieldError(errors, optionsPath, 'Proposal outcomeSchema "options" must be a non-nullable array')
    return errors
  }

  const optionItemPath = `${optionsPath}.items`
  const optionItem = optionsNode.items
  if (!isPlainObject(optionItem) || optionItem.type !== 'object' || optionItem.nullable === true) {
    addFieldError(errors, optionItemPath, 'Proposal "options.items" must be a non-nullable object')
    return errors
  }

  const optionRequired = new Set(Array.isArray(optionItem.required) ? optionItem.required : [])
  const optionProps = isPlainObject(optionItem.properties)
    ? (optionItem.properties as Record<string, JsonSchemaNode>)
    : {}

  if (!optionRequired.has('actions')) {
    addFieldError(errors, `${optionItemPath}.required`, 'Proposal option items must require "actions"')
  }

  for (const stringProp of ['id', 'label', 'rationale'] as const) {
    const propNode = optionProps[stringProp]
    if (propNode !== undefined && (!isPlainObject(propNode) || propNode.type !== 'string')) {
      addFieldError(errors, `${optionItemPath}.properties.${stringProp}`, `Optional option "${stringProp}" must have type "string"`)
    }
  }
  if (optionProps.confidence !== undefined) {
    if (!isPlainObject(optionProps.confidence) || optionProps.confidence.type !== 'number') {
      addFieldError(errors, `${optionItemPath}.properties.confidence`, 'Optional option "confidence" must have type "number"')
    }
  }

  const actionsPath = `${optionItemPath}.properties.actions`
  const actionsNode = optionProps.actions
  if (!isPlainObject(actionsNode) || actionsNode.type !== 'array' || actionsNode.nullable === true) {
    addFieldError(errors, actionsPath, 'Proposal option "actions" must be a non-nullable array')
    return errors
  }
  if (typeof actionsNode.minItems !== 'number' || actionsNode.minItems < 1) {
    addFieldError(errors, `${actionsPath}.minItems`, 'Proposal option "actions" must declare minItems >= 1')
  }

  const actionItemPath = `${actionsPath}.items`
  const actionItem = actionsNode.items
  if (!isPlainObject(actionItem) || actionItem.type !== 'object' || actionItem.nullable === true) {
    addFieldError(errors, actionItemPath, 'Proposal "actions.items" must be a non-nullable object')
    return errors
  }

  const actionRequired = new Set(Array.isArray(actionItem.required) ? actionItem.required : [])
  const actionProps = isPlainObject(actionItem.properties)
    ? (actionItem.properties as Record<string, JsonSchemaNode>)
    : {}

  if (!actionRequired.has('type')) {
    addFieldError(errors, `${actionItemPath}.required`, 'Proposal action items must require "type"')
  }
  if (!actionRequired.has('payload')) {
    addFieldError(errors, `${actionItemPath}.required`, 'Proposal action items must require "payload"')
  }

  const typePath = `${actionItemPath}.properties.type`
  const typeNode = actionProps.type
  const isStringTypeNode =
    isPlainObject(typeNode) &&
    typeNode.nullable !== true &&
    (typeNode.type === 'string' || typeof typeNode.const === 'string')

  if (!isStringTypeNode) {
    addFieldError(errors, typePath, 'Proposal action "type" must be a non-nullable string')
  } else if (allowedActions && allowedActions.length > 0) {
    const allowedSet = new Set(allowedActions)
    if (typeof typeNode.const === 'string') {
      if (!allowedSet.has(typeNode.const)) {
        addFieldError(
          errors,
          typePath,
          `Proposal action "type" const "${typeNode.const}" must be in allowedActions`,
        )
      }
    } else if (Array.isArray(typeNode.enum) && typeNode.enum.length > 0) {
      const invalid = typeNode.enum.filter((val) => typeof val !== 'string' || !allowedSet.has(val))
      if (invalid.length > 0) {
        addFieldError(
          errors,
          typePath,
          `Proposal action "type" enum values must be a subset of allowedActions (invalid: ${invalid.join(', ')})`,
        )
      }
    } else {
      addFieldError(
        errors,
        typePath,
        'When allowedActions is set, action "type" must declare a const or non-empty enum subset of allowedActions',
      )
    }
  }

  const payloadPath = `${actionItemPath}.properties.payload`
  const payloadNode = actionProps.payload
  if (
    !isPlainObject(payloadNode) ||
    payloadNode.type !== 'object' ||
    payloadNode.nullable === true ||
    !isPlainObject(payloadNode.properties) ||
    Object.keys(payloadNode.properties).length === 0
  ) {
    addFieldError(
      errors,
      payloadPath,
      'Proposal action "payload" must be a non-nullable object with at least one declared property',
    )
  }

  const riskPath = `${actionItemPath}.properties.risk`
  const riskNode = actionProps.risk
  if (riskNode !== undefined) {
    if (!isPlainObject(riskNode) || riskNode.nullable === true) {
      addFieldError(errors, riskPath, 'Optional action "risk" must be a non-nullable schema object')
    } else if (riskNode.const !== undefined) {
      if (typeof riskNode.const !== 'string' || !ALLOWED_RISK_TIERS.has(riskNode.const)) {
        addFieldError(errors, riskPath, 'Optional action "risk" const must be one of low, medium, high')
      }
    } else if (
      riskNode.type !== 'string' ||
      !Array.isArray(riskNode.enum) ||
      riskNode.enum.length === 0 ||
      !riskNode.enum.every((tier) => typeof tier === 'string' && ALLOWED_RISK_TIERS.has(tier))
    ) {
      addFieldError(errors, riskPath, 'Optional action "risk" must be a string enum with a non-empty subset of low, medium, high')
    }
  }

  return errors
}

export type UiAgentDefinitionHashInput = {
  effectiveInstructions: string
  effectiveTools: readonly string[]
  skills: readonly string[]
  allowedActions: readonly string[] | null
  outcomeSchema: JsonSchemaNode
  facts: readonly AgentFact[] | null
  defaultProvider: string | null
  defaultModel: string | null
  modelSettings: AiAgentHttpCallSettings | null
  maxSteps: number | null
  resultKind: AgentDefinitionResultKind
  agentType: AgentType
  acceptedMediaTypes?: readonly AiAgentAcceptedMediaType[] | null
  attachmentLimits?: AgentAttachmentLimits | null
}

/**
 * Canonical `sha256:` content hash over a UI-defined agent's effective runtime
 * contract (including merged skill instructions and tools).
 */
export function computeUiAgentDefinitionHash(input: UiAgentDefinitionHashInput): string {
  const acceptedMediaTypes =
    input.acceptedMediaTypes && input.acceptedMediaTypes.length > 0
      ? [...input.acceptedMediaTypes].sort(compareCodePoints)
      : undefined
  const attachmentLimits =
    input.attachmentLimits && Object.keys(input.attachmentLimits).length > 0
      ? input.attachmentLimits
      : undefined
  const canonical = canonicalJsonStringify({
    effectiveInstructions: input.effectiveInstructions,
    effectiveTools: [...input.effectiveTools].sort(compareCodePoints),
    skills: [...input.skills].sort(compareCodePoints),
    allowedActions: input.allowedActions ? [...input.allowedActions].sort(compareCodePoints) : null,
    outcomeSchema: input.outcomeSchema,
    facts: input.facts ?? null,
    defaultProvider: input.defaultProvider ?? null,
    defaultModel: input.defaultModel ?? null,
    modelSettings: input.modelSettings ?? null,
    maxSteps: input.maxSteps ?? null,
    resultKind: input.resultKind,
    agentType: input.agentType,
    ...(acceptedMediaTypes ? { acceptedMediaTypes } : {}),
    ...(attachmentLimits ? { attachmentLimits } : {}),
  })
  const digest = createHash('sha256').update(canonical).digest('hex')
  return `${DEFINITION_HASH_PREFIX}${digest}`
}

async function resolveDefaultToolLookup(): Promise<(toolId: string) => CompileToolLike | undefined> {
  const { loadAllModuleTools } = await import(
    '@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-loader'
  )
  const { getToolRegistry } = await import(
    '@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-registry'
  )
  await loadAllModuleTools()
  const registry = getToolRegistry()
  return (toolId: string) => registry.getTool(toolId) as CompileToolLike | undefined
}

async function resolveDefaultSkillLookup(): Promise<(skillId: string) => SkillRegistryEntry | undefined> {
  await ensureSkillsLoaded()
  return (skillId: string) => getSkillEntry(skillId)
}

function validateAndCollectTool(
  toolId: string,
  agentId: string,
  sourcePath: string,
  mode: 'authoring' | 'runtime',
  getTool: (id: string) => CompileToolLike | undefined,
): CompileToolLike {
  if (INTERNAL_AO_TOOL_SET.has(toolId)) {
    if (mode === 'runtime') {
      throw new AgentDefinitionStaleError(agentId, `internal harness tool "${toolId}" is forbidden`)
    }
    throw new AgentDefinitionCompileError(
      422,
      'agent_definition_forbidden_tool',
      `Tool "${toolId}" is an internal Agent Orchestrator tool and cannot be attached to UI-defined agents`,
      { [sourcePath]: [`Forbidden internal tool "${toolId}"`] },
    )
  }

  const tool = getTool(toolId)
  if (!tool) {
    if (mode === 'runtime') {
      throw new AgentDefinitionStaleError(agentId, `referenced tool "${toolId}" is no longer registered`)
    }
    throw new AgentDefinitionCompileError(
      422,
      'agent_definition_unknown_tool',
      `Tool "${toolId}" is not registered in the AI tool registry`,
      { [sourcePath]: [`Unknown tool "${toolId}"`] },
    )
  }

  if (tool.isMutation === true) {
    if (mode === 'runtime') {
      throw new AgentDefinitionStaleError(agentId, `referenced tool "${toolId}" is a mutation tool`)
    }
    throw new AgentDefinitionCompileError(
      422,
      'agent_definition_mutation_tool_forbidden',
      `Mutation tool "${toolId}" is forbidden; UI-defined agents are strictly propose-only`,
      { [sourcePath]: [`Mutation tool "${toolId}" is not allowed`] },
    )
  }

  if (Boolean(tool.agentRef)) {
    if (mode === 'runtime') {
      throw new AgentDefinitionStaleError(agentId, `agent-as-tool "${toolId}" is forbidden`)
    }
    throw new AgentDefinitionCompileError(
      422,
      'agent_definition_forbidden_tool',
      `Agent-as-tool "${toolId}" cannot be attached to UI-defined agents`,
      { [sourcePath]: [`Agent-as-tool "${toolId}" is not allowed`] },
    )
  }

  return tool
}

/**
 * Pure, filesystem-free compiler for DB-backed UI-defined agents (`custom.<slug>`).
 *
 * Enforces:
 * - 57-char slug regex so `custom.<slug>` <= 64 chars (OpenAI `json_schema.name` limit)
 * - Read-only propose-only tool gate + rejection of `agentRef` and `INTERNAL_AO_TOOL_IDS`
 * - Skill resolution and skill-tool validation (authored vs. effective separation)
 * - Fail-closed `outcomeSchema` subset compilation, strict proposal envelope & `allowedActions`
 * - `aiAgentHttpCallSettingsSchema` validation & `defaultModel`-requires-`defaultProvider` check
 * - `attachStrictModelSchema` for provider-native strict structured output
 * - Skill-inclusive canonical `sha256:` `definitionHash`
 */
export async function compileAgentDefinition(
  input: AgentDefinitionCompileInput,
  options: CompileAgentDefinitionOptions = {},
): Promise<CompiledAgentDefinition> {
  const mode = options.mode ?? 'authoring'
  const includeSensitive = options.includeSensitive ?? true

  // 1. Slug & canonical agentId
  const slug = typeof input.slug === 'string' ? input.slug.trim() : ''
  if (!AGENT_DEFINITION_SLUG_REGEX.test(slug)) {
    throw new AgentDefinitionCompileError(
      422,
      'agent_definition_invalid_slug',
      `Slug must match ${AGENT_DEFINITION_SLUG_REGEX.source} (2–${AGENT_DEFINITION_MAX_SLUG_LENGTH} chars)`,
      { slug: ['Must start with a lowercase letter and contain 2–57 lowercase letters, digits, underscores, or hyphens'] },
    )
  }
  const agentId = `${CUSTOM_AGENT_ID_PREFIX}${slug}`
  if (input.agentId && input.agentId !== agentId) {
    throw new AgentDefinitionCompileError(
      422,
      'agent_definition_invalid_slug',
      `agentId "${input.agentId}" does not match canonical "${agentId}"`,
      { slug: [`Canonical agentId must be "${agentId}"`] },
    )
  }

  // 2. Agent type & result kind
  const parsedAgentType = agentTypeSchema.safeParse(input.agentType)
  if (!parsedAgentType.success) {
    throw new AgentDefinitionCompileError(
      422,
      'agent_definition_invalid_agent_type',
      `Invalid agentType "${String(input.agentType)}"`,
      { agentType: ['Must be one of researcher, decision_maker, action'] },
    )
  }
  const agentType = parsedAgentType.data

  if (input.resultKind !== 'research' && input.resultKind !== 'proposal') {
    throw new AgentDefinitionCompileError(
      422,
      'agent_definition_invalid_result_kind',
      `Invalid resultKind "${String(input.resultKind)}" (only research and proposal are supported)`,
      { resultKind: ['Must be "research" or "proposal"'] },
    )
  }
  const resultKind: AgentDefinitionResultKind = input.resultKind

  // 3. Instructions & sampleInput caps (when sensitive fields are included)
  const authoredInstructions = includeSensitive ? (input.instructions ?? '') : ''
  if (includeSensitive) {
    if (typeof authoredInstructions !== 'string' || authoredInstructions.trim().length === 0) {
      throw new AgentDefinitionCompileError(
        422,
        'agent_definition_invalid_instructions',
        'Instructions must be a non-empty string',
        { instructions: ['Instructions are required'] },
      )
    }
    if (authoredInstructions.length > AGENT_DEFINITION_MAX_INSTRUCTIONS_CHARS) {
      throw new AgentDefinitionCompileError(
        422,
        'agent_definition_invalid_instructions',
        `Instructions exceed ${AGENT_DEFINITION_MAX_INSTRUCTIONS_CHARS} characters`,
        { instructions: [`Maximum ${AGENT_DEFINITION_MAX_INSTRUCTIONS_CHARS} characters`] },
      )
    }
    if (input.sampleInput !== undefined && input.sampleInput !== null) {
      const sampleBytes = measureSerializedBytes(input.sampleInput)
      if (sampleBytes === null || sampleBytes > AGENT_DEFINITION_MAX_SAMPLE_INPUT_BYTES) {
        throw new AgentDefinitionCompileError(
          422,
          'agent_definition_invalid_sample_input',
          `sampleInput exceeds ${AGENT_DEFINITION_MAX_SAMPLE_INPUT_BYTES} bytes`,
          { sampleInput: [`Must be valid JSON within ${AGENT_DEFINITION_MAX_SAMPLE_INPUT_BYTES} bytes`] },
        )
      }
    }
  }

  // 4. Model pairing, modelSettings, maxSteps
  const defaultProvider =
    typeof input.defaultProvider === 'string' && input.defaultProvider.trim().length > 0
      ? input.defaultProvider.trim()
      : null
  const defaultModel =
    typeof input.defaultModel === 'string' && input.defaultModel.trim().length > 0
      ? input.defaultModel.trim()
      : null

  if (defaultModel !== null && defaultProvider === null) {
    throw new AgentDefinitionCompileError(
      422,
      'agent_definition_model_requires_provider',
      'defaultModel cannot be set without defaultProvider',
      { defaultModel: ['Select a provider before choosing a model'] },
    )
  }

  let modelSettings: AiAgentHttpCallSettings | null = null
  if (input.modelSettings !== undefined && input.modelSettings !== null) {
    const parsedSettings = aiAgentHttpCallSettingsSchema.safeParse(input.modelSettings)
    if (!parsedSettings.success) {
      const issues = parsedSettings.error.issues.map(
        (issue) => `${issue.path.join('.') || 'modelSettings'}: ${issue.message}`,
      )
      throw new AgentDefinitionCompileError(
        422,
        'agent_definition_invalid_model_settings',
        `Invalid modelSettings: ${issues.join('; ')}`,
        { modelSettings: issues },
      )
    }
    modelSettings = Object.keys(parsedSettings.data).length > 0 ? parsedSettings.data : null
  }

  let maxSteps: number | null = null
  if (input.maxSteps !== undefined && input.maxSteps !== null) {
    if (
      typeof input.maxSteps !== 'number' ||
      !Number.isInteger(input.maxSteps) ||
      input.maxSteps < AGENT_DEFINITION_MIN_STEPS ||
      input.maxSteps > AGENT_DEFINITION_MAX_STEPS
    ) {
      throw new AgentDefinitionCompileError(
        422,
        'agent_definition_invalid_max_steps',
        `maxSteps must be an integer between ${AGENT_DEFINITION_MIN_STEPS} and ${AGENT_DEFINITION_MAX_STEPS}`,
        { maxSteps: [`Must be an integer from ${AGENT_DEFINITION_MIN_STEPS} to ${AGENT_DEFINITION_MAX_STEPS}`] },
      )
    }
    maxSteps = input.maxSteps
  }

  // 5. Required features
  const rawRequired = Array.isArray(input.requiredFeatures) ? [...input.requiredFeatures] : []
  const normalizedFeatures = normalizeAgentRequiredFeatures(agentId, [
    AGENT_DEFINITION_DEFAULT_REQUIRED_FEATURE,
    ...rawRequired,
  ]) ?? [AGENT_DEFINITION_DEFAULT_REQUIRED_FEATURE]
  if (normalizedFeatures.length > AGENT_DEFINITION_MAX_REQUIRED_FEATURES) {
    throw new AgentDefinitionCompileError(
      422,
      'agent_definition_invalid_required_features',
      `requiredFeatures exceeds max of ${AGENT_DEFINITION_MAX_REQUIRED_FEATURES}`,
      { requiredFeatures: [`Maximum ${AGENT_DEFINITION_MAX_REQUIRED_FEATURES} features`] },
    )
  }

  // 5b. Native input attachments (acceptedMediaTypes + attachmentLimits)
  let acceptedMediaTypes: AiAgentAcceptedMediaType[] | undefined
  if (input.acceptedMediaTypes !== undefined && input.acceptedMediaTypes !== null) {
    if (!Array.isArray(input.acceptedMediaTypes)) {
      throw new AgentDefinitionCompileError(
        422,
        'agent_definition_invalid_attachments',
        'acceptedMediaTypes must be an array of image, pdf, or file',
        { acceptedMediaTypes: ['Must be an array of image, pdf, or file'] },
      )
    }
    const allowedMedia = new Set<string>(ACCEPTED_MEDIA_TYPES)
    const dedupedMedia: AiAgentAcceptedMediaType[] = []
    for (const rawEntry of input.acceptedMediaTypes) {
      const normalized = typeof rawEntry === 'string' ? rawEntry.trim() : ''
      if (!allowedMedia.has(normalized)) {
        throw new AgentDefinitionCompileError(
          422,
          'agent_definition_invalid_attachments',
          `Invalid acceptedMediaTypes entry "${String(rawEntry)}"`,
          { acceptedMediaTypes: [`Unsupported media type "${String(rawEntry)}"; expected image, pdf, or file`] },
        )
      }
      const typed = normalized as AiAgentAcceptedMediaType
      if (!dedupedMedia.includes(typed)) dedupedMedia.push(typed)
    }
    if (dedupedMedia.length > 0) acceptedMediaTypes = dedupedMedia
  }

  let attachmentLimits: AgentAttachmentLimits | undefined
  if (input.attachmentLimits !== undefined && input.attachmentLimits !== null) {
    const parsedLimits = agentDefinitionAttachmentLimitsSchema.safeParse(input.attachmentLimits)
    if (!parsedLimits.success) {
      const issues = parsedLimits.error.issues.map(
        (issue) => `${issue.path.join('.') || 'attachmentLimits'}: ${issue.message}`,
      )
      throw new AgentDefinitionCompileError(
        422,
        'agent_definition_invalid_attachment_limits',
        `Invalid attachmentLimits: ${issues.join('; ')}`,
        { attachmentLimits: issues },
      )
    }
    if (Object.keys(parsedLimits.data).length > 0) {
      attachmentLimits = parsedLimits.data
    }
  }

  // 6. Facts
  let facts: AgentFact[] | undefined
  if (input.facts !== undefined && input.facts !== null) {
    if (!Array.isArray(input.facts)) {
      throw new AgentDefinitionCompileError(
        422,
        'agent_definition_invalid_facts',
        'facts must be an array',
        { facts: ['Must be an array of fact declarations'] },
      )
    }
    if (input.facts.length > AGENT_DEFINITION_MAX_FACTS) {
      throw new AgentDefinitionCompileError(
        422,
        'agent_definition_invalid_facts',
        `facts exceeds max of ${AGENT_DEFINITION_MAX_FACTS}`,
        { facts: [`Maximum ${AGENT_DEFINITION_MAX_FACTS} facts`] },
      )
    }
    const parsedFacts: AgentFact[] = []
    for (let i = 0; i < input.facts.length; i += 1) {
      const parsed = agentFactSchema.safeParse(input.facts[i])
      if (!parsed.success) {
        const msg = parsed.error.issues.map((iss) => `${iss.path.join('.') || 'fact'}: ${iss.message}`).join('; ')
        throw new AgentDefinitionCompileError(
          422,
          'agent_definition_invalid_facts',
          `Invalid fact at index ${i}: ${msg}`,
          { [`facts.${i}`]: [msg] },
        )
      }
      parsedFacts.push(parsed.data)
    }
    facts = parsedFacts
  }

  // 7. Tools & skills validation + authored vs. effective merging
  const authoredTools = Array.from(new Set(input.tools.map((id) => id.trim()).filter(Boolean)))
  if (authoredTools.length > AGENT_DEFINITION_MAX_TOOLS) {
    throw new AgentDefinitionCompileError(
      422,
      'agent_definition_too_many_tools',
      `tools exceeds max of ${AGENT_DEFINITION_MAX_TOOLS}`,
      { tools: [`Maximum ${AGENT_DEFINITION_MAX_TOOLS} tools`] },
    )
  }

  const skillIds = Array.from(new Set(input.skills.map((id) => id.trim()).filter(Boolean)))
  if (skillIds.length > AGENT_DEFINITION_MAX_SKILLS) {
    throw new AgentDefinitionCompileError(
      422,
      'agent_definition_too_many_skills',
      `skills exceeds max of ${AGENT_DEFINITION_MAX_SKILLS}`,
      { skills: [`Maximum ${AGENT_DEFINITION_MAX_SKILLS} skills`] },
    )
  }

  const getSkill = options.deps?.getSkill ?? (skillIds.length > 0 ? await resolveDefaultSkillLookup() : () => undefined)
  const resolvedSkills: SkillRegistryEntry[] = []
  for (const skillId of skillIds) {
    const skill = getSkill(skillId)
    if (!skill) {
      if (mode === 'runtime') {
        throw new AgentDefinitionStaleError(agentId, `referenced skill "${skillId}" is no longer registered`)
      }
      throw new AgentDefinitionCompileError(
        422,
        'agent_definition_unknown_skill',
        `Skill "${skillId}" is not registered`,
        { skills: [`Unknown skill "${skillId}"`] },
      )
    }
    resolvedSkills.push(skill)
  }

  const allToolIdsToValidate = new Set<string>(authoredTools)
  for (const skill of resolvedSkills) {
    for (const toolId of skill.tools) {
      allToolIdsToValidate.add(toolId)
    }
  }

  const getTool =
    options.deps?.getTool ??
    (allToolIdsToValidate.size > 0 ? await resolveDefaultToolLookup() : () => undefined)

  const resolvedToolsById = new Map<string, CompileToolLike>()
  for (const toolId of authoredTools) {
    resolvedToolsById.set(toolId, validateAndCollectTool(toolId, agentId, 'tools', mode, getTool))
  }
  for (const skill of resolvedSkills) {
    for (const toolId of skill.tools) {
      if (!resolvedToolsById.has(toolId)) {
        resolvedToolsById.set(toolId, validateAndCollectTool(toolId, agentId, 'skills', mode, getTool))
      }
    }
  }

  const effectiveTools = Array.from(resolvedToolsById.keys())
  const skillSections = resolvedSkills.map(
    (skill) => `## Skill: ${skill.label}\n${skill.instructions}`,
  )
  const untrustedAttachmentSection = acceptedMediaTypes?.length ? [UNTRUSTED_ATTACHMENT_INSTRUCTION] : []
  const effectiveInstructions = includeSensitive
    ? [authoredInstructions, ...skillSections, ...untrustedAttachmentSection].join('\n\n')
    : ''

  // 8. allowedActions validation & vocabulary narrowing
  let narrowedAllowedActions: string[] | undefined
  if (input.allowedActions !== undefined && input.allowedActions !== null) {
    if (!Array.isArray(input.allowedActions)) {
      throw new AgentDefinitionCompileError(
        422,
        'agent_definition_invalid_allowed_actions',
        'allowedActions must be an array of action ids or null',
        { allowedActions: ['Must be an array of strings or null'] },
      )
    }
    if (resultKind === 'research') {
      if (input.allowedActions.length > 0) {
        throw new AgentDefinitionCompileError(
          422,
          'agent_definition_allowed_actions_not_permitted',
          'allowedActions is only valid for proposal agents',
          { allowedActions: ['Research agents cannot declare allowedActions'] },
        )
      }
    } else {
      if (input.allowedActions.length === 0) {
        throw new AgentDefinitionCompileError(
          422,
          'agent_definition_empty_allowed_actions',
          'allowedActions must be null/omitted or contain at least one action',
          { allowedActions: ['Select at least one action or leave unrestricted (null)'] },
        )
      }
      const dedupedActions = Array.from(new Set(input.allowedActions.map((a) => a.trim()).filter(Boolean)))
      if (dedupedActions.length === 0) {
        throw new AgentDefinitionCompileError(
          422,
          'agent_definition_empty_allowed_actions',
          'allowedActions must contain at least one non-empty action id',
          { allowedActions: ['Action ids must be non-empty strings'] },
        )
      }
      if (dedupedActions.length > AGENT_DEFINITION_MAX_ALLOWED_ACTIONS) {
        throw new AgentDefinitionCompileError(
          422,
          'agent_definition_too_many_allowed_actions',
          `allowedActions exceeds max of ${AGENT_DEFINITION_MAX_ALLOWED_ACTIONS}`,
          { allowedActions: [`Maximum ${AGENT_DEFINITION_MAX_ALLOWED_ACTIONS} allowed actions`] },
        )
      }

      if (mode === 'authoring') {
        const loadVocab = options.deps?.loadVocabulary ?? loadActionVocabulary
        const vocabulary = await loadVocab()
        if (!vocabulary.available) {
          throw new AgentDefinitionCompileError(
            503,
            'agent_definition_vocabulary_unavailable',
            'Action vocabulary is unavailable; cannot validate allowedActions',
          )
        }
        const unknownActions = dedupedActions.filter(
          (action) => !vocabulary.commandIds.has(action) && !vocabulary.activityTypeIds.has(action),
        )
        if (unknownActions.length > 0) {
          throw new AgentDefinitionCompileError(
            422,
            'agent_definition_unknown_action',
            `Unknown action(s) in allowedActions: ${unknownActions.join(', ')}`,
            { allowedActions: unknownActions.map((a) => `Unknown action "${a}"`) },
          )
        }
        narrowedAllowedActions = narrowAllowedActions(vocabulary, agentId, dedupedActions)
      } else {
        narrowedAllowedActions = dedupedActions
      }
    }
  }

  // 9. Outcome schema caps, JSON-Schema subset compilation & proposal envelope check
  const outcomeSchema = input.outcomeSchema as JsonSchemaNode
  if (!isPlainObject(outcomeSchema)) {
    throw new AgentDefinitionCompileError(
      422,
      'agent_definition_invalid_outcome_schema',
      'outcomeSchema must be a JSON Schema object',
      { outcomeSchema: ['Must be a JSON Schema object'] },
    )
  }
  const schemaBytes = measureSerializedBytes(outcomeSchema)
  if (schemaBytes === null || schemaBytes > AGENT_DEFINITION_MAX_OUTCOME_SCHEMA_BYTES) {
    throw new AgentDefinitionCompileError(
      422,
      'agent_definition_invalid_outcome_schema',
      `outcomeSchema exceeds ${AGENT_DEFINITION_MAX_OUTCOME_SCHEMA_BYTES} bytes`,
      { outcomeSchema: [`Must be valid JSON within ${AGENT_DEFINITION_MAX_OUTCOME_SCHEMA_BYTES} bytes`] },
    )
  }
  const schemaDepth = measureJsonSchemaDepth(outcomeSchema)
  if (schemaDepth > AGENT_DEFINITION_MAX_OUTCOME_SCHEMA_DEPTH) {
    throw new AgentDefinitionCompileError(
      422,
      'agent_definition_invalid_outcome_schema',
      `outcomeSchema nesting depth (${schemaDepth}) exceeds maximum of ${AGENT_DEFINITION_MAX_OUTCOME_SCHEMA_DEPTH}`,
      { outcomeSchema: [`Maximum nesting depth is ${AGENT_DEFINITION_MAX_OUTCOME_SCHEMA_DEPTH}`] },
    )
  }

  try {
    jsonSchemaToZod(outcomeSchema)
  } catch (err) {
    const detail =
      err instanceof UnsupportedOutcomeSchemaError
        ? err.message.replace(/^\[internal\]\s*/, '')
        : err instanceof Error
          ? err.message
          : String(err)
    throw new AgentDefinitionCompileError(
      422,
      'agent_definition_invalid_outcome_schema',
      detail,
      { outcomeSchema: [detail] },
    )
  }

  if (resultKind === 'proposal') {
    const envelopeErrors = validateProposalEnvelopeSchema(outcomeSchema, narrowedAllowedActions ?? null)
    if (Object.keys(envelopeErrors).length > 0) {
      const summary = Object.entries(envelopeErrors)
        .map(([field, messages]) => `${field}: ${messages.join('; ')}`)
        .join('; ')
      throw new AgentDefinitionCompileError(
        422,
        'agent_definition_invalid_proposal_envelope',
        summary,
        envelopeErrors,
      )
    }
  }

  const { resultSchema } = compileOutcome({ kind: resultKind, schema: outcomeSchema })

  // 10. Definition hash (recomputed from live effective instructions/tools when sensitive data is loaded)
  const definitionHash = includeSensitive
    ? computeUiAgentDefinitionHash({
        effectiveInstructions,
        effectiveTools,
        skills: skillIds,
        allowedActions: narrowedAllowedActions ?? null,
        outcomeSchema,
        facts: facts ?? null,
        defaultProvider,
        defaultModel,
        modelSettings,
        maxSteps,
        resultKind,
        agentType,
        acceptedMediaTypes: acceptedMediaTypes ?? null,
        attachmentLimits: attachmentLimits ?? null,
      })
    : (input.definitionHash ?? '')

  // 11. Build compiled AgentRegistryEntry & attach strict model schema
  const entry: AgentRegistryEntry = {
    id: agentId,
    moduleId: 'agent_orchestrator',
    resultKind,
    agentType,
    ...(narrowedAllowedActions !== undefined ? { allowedActions: narrowedAllowedActions } : {}),
    schema: resultSchema,
    tools: authoredTools,
    skills: skillIds,
    subAgents: [],
    label: input.label,
    description: input.description,
    instructions: authoredInstructions,
    ...(includeSensitive ? { effectiveInstructions } : {}),
    effectiveTools,
    ...(definitionHash ? { definitionHash } : {}),
    ...(input.version !== undefined ? { version: input.version } : {}),
    ...(defaultProvider ? { defaultProvider } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    ...(modelSettings ? { modelSettings } : {}),
    ...(maxSteps !== null ? { loop: { maxSteps } } : {}),
    runtime: 'native',
    definitionSource: 'ui',
    outcomeSchema,
    ...(includeSensitive && input.sampleInput !== undefined && input.sampleInput !== null
      ? { sampleInput: input.sampleInput }
      : {}),
    ...(facts !== undefined ? { facts } : {}),
    ...(acceptedMediaTypes ? { acceptedMediaTypes } : {}),
    ...(attachmentLimits ? { attachmentLimits } : {}),
    requiredFeatures: normalizedFeatures,
  }

  attachStrictModelSchema(entry)

  return {
    entry,
    definitionHash,
    effectiveInstructions,
    effectiveTools,
    resolvedSkills,
    resolvedTools: Array.from(resolvedToolsById.values()),
    ...(narrowedAllowedActions !== undefined ? { narrowedAllowedActions } : {}),
  }
}

/**
 * Builds a degraded `AgentRegistryEntry` (`stale: true`, `staleReason`) when a
 * persisted UI-defined agent fails runtime compilation (e.g. a referenced tool
 * or skill was removed in a code deploy). Keeps org agent lists, Work Inbox
 * labels, OTel export, eval reports, and author detail pages functional while
 * direct execution still fails closed with `503 agent_definition_stale_reference`.
 */
export function buildDegradedStaleAgentEntry(
  input: Pick<
    AgentDefinitionCompileInput,
    | 'slug'
    | 'agentId'
    | 'version'
    | 'definitionHash'
    | 'label'
    | 'description'
    | 'agentType'
    | 'resultKind'
    | 'tools'
    | 'skills'
    | 'allowedActions'
    | 'facts'
    | 'outcomeSchema'
    | 'defaultProvider'
    | 'defaultModel'
    | 'modelSettings'
    | 'maxSteps'
    | 'requiredFeatures'
    | 'acceptedMediaTypes'
    | 'attachmentLimits'
  >,
  staleReason: string,
  sensitive?: { instructions?: string; sampleInput?: unknown },
): AgentRegistryEntry {
  const agentId = input.agentId ?? `${CUSTOM_AGENT_ID_PREFIX}${input.slug}`
  const resultKind: AgentDefinitionResultKind = input.resultKind === 'proposal' ? 'proposal' : 'research'
  const parsedAgentType = agentTypeSchema.safeParse(input.agentType)
  const agentType = parsedAgentType.success ? parsedAgentType.data : undefined
  const fallbackSchema = z.object({ kind: z.literal(resultKind) }).passthrough()
  const requiredFeatures = normalizeAgentRequiredFeatures(agentId, [
    AGENT_DEFINITION_DEFAULT_REQUIRED_FEATURE,
    ...(input.requiredFeatures ?? []),
  ]) ?? [AGENT_DEFINITION_DEFAULT_REQUIRED_FEATURE]

  return {
    id: agentId,
    moduleId: 'agent_orchestrator',
    resultKind,
    ...(agentType ? { agentType } : {}),
    ...(Array.isArray(input.allowedActions) ? { allowedActions: [...input.allowedActions] } : {}),
    schema: fallbackSchema,
    tools: [...input.tools],
    skills: [...input.skills],
    subAgents: [],
    label: input.label,
    description: input.description,
    instructions: sensitive?.instructions ?? '',
    ...(sensitive && sensitive.sampleInput !== undefined && sensitive.sampleInput !== null
      ? { sampleInput: sensitive.sampleInput }
      : {}),
    ...(input.definitionHash ? { definitionHash: input.definitionHash } : {}),
    ...(input.version !== undefined ? { version: input.version } : {}),
    ...(input.defaultProvider ? { defaultProvider: input.defaultProvider } : {}),
    ...(input.defaultModel ? { defaultModel: input.defaultModel } : {}),
    ...(input.modelSettings ? { modelSettings: input.modelSettings as AiAgentHttpCallSettings } : {}),
    ...(input.maxSteps != null ? { loop: { maxSteps: input.maxSteps } } : {}),
    runtime: 'native',
    definitionSource: 'ui',
    ...(isPlainObject(input.outcomeSchema) ? { outcomeSchema: input.outcomeSchema as JsonSchemaNode } : {}),
    ...(Array.isArray(input.facts) ? { facts: input.facts as AgentFact[] } : {}),
    ...(Array.isArray(input.acceptedMediaTypes) && input.acceptedMediaTypes.length > 0
      ? { acceptedMediaTypes: [...input.acceptedMediaTypes] as AiAgentAcceptedMediaType[] }
      : {}),
    ...(input.attachmentLimits && isPlainObject(input.attachmentLimits) && Object.keys(input.attachmentLimits).length > 0
      ? { attachmentLimits: input.attachmentLimits as AgentAttachmentLimits }
      : {}),
    requiredFeatures,
    stale: true,
    staleReason,
  }
}

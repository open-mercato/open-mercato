import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { z } from 'zod'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { isOrganizationAccessAllowed } from '@open-mercato/shared/lib/auth/organizationAccess'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AI_AGENT_HTTP_MAX_OUTPUT_TOKENS } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-call-contract'
import {
  AiChatConversationAccessError,
  createConversationStorage,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/conversation-storage'
import type { AiToolDefinition, McpToolContext } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'
import type { AuthoringResultKind } from '../../components/authoring/types'
import type { AgentFactView } from '../../components/types'
import { AgentDefinition } from '../../data/entities'
import {
  AGENT_REQUIRED_FEATURE_PATTERN,
  agentDefinitionResultKindSchema,
  agentDefinitionSlugSchema,
  agentFactSchema,
  agentTypeSchema,
  type AgentType,
} from '../../data/validators'
import {
  AGENT_DEFINITION_DEFAULT_REQUIRED_FEATURE,
  AGENT_DEFINITION_MAX_ALLOWED_ACTIONS,
  AGENT_DEFINITION_MAX_FACTS,
  AGENT_DEFINITION_MAX_INSTRUCTIONS_CHARS,
  AGENT_DEFINITION_MAX_OUTCOME_SCHEMA_BYTES,
  AGENT_DEFINITION_MAX_REQUIRED_FEATURES,
  AGENT_DEFINITION_MAX_SAMPLE_INPUT_BYTES,
  AGENT_DEFINITION_MAX_SKILLS,
  AGENT_DEFINITION_MAX_STEPS,
  AGENT_DEFINITION_MAX_TOOLS,
  AGENT_DEFINITION_MIN_STEPS,
  AGENT_DEFINITION_SLUG_REGEX,
} from '../sdk/compileAgentDefinition'
import { CUSTOM_AGENT_ID_PREFIX } from '../sdk/agentDefinitionSource'
import { ensureSkillsLoaded, getSkillEntry } from '../sdk/defineSkill'
import {
  AGENTS_AUTHOR_FEATURE,
  normalizeStoredSampleInput,
  validateAndCompileAgentDefinition,
  type CallerAclSnapshot,
} from './agentDefinitionValidation'
import {
  AGENT_AUTHOR_ID,
  AGENT_DRAFT_CARD_COMPONENT_ID,
  AUTHOR_INSPECT_CATALOG_TOOL_ID,
  AUTHOR_PROPOSE_DRAFT_TOOL_ID,
} from './authoringConstants'
import { loadAuthoringCatalog } from './loadAuthoringCatalog'
import {
  buildManagedProposalSchema,
  defaultResearchSchema,
  updateProposalAllowedActions,
} from './outcomeSchemaBuilders'

const logger = createLogger('agent_orchestrator').child({ component: 'authoring-tools' })

function reportAuthoringFallbackError(error: unknown, code: string): void {
  logger.warn('Unexpected error in authoring tool helper; failing closed', { code, err: error })
  try {
    getTelemetryRuntime()?.reportError(error, { module: 'agent_orchestrator', code })
  } catch {
    // Telemetry failures must not break fail-closed authoring checks.
  }
}

export const INSTRUCTIONS_PREVIEW_CAP = 4_000
export const SAMPLE_INPUT_PREVIEW_CAP = 2_000
export const OUTCOME_SCHEMA_PREVIEW_CAP = 4_000

export const CUSTOM_AGENT_ID_REGEX = /^custom\.[a-z][a-z0-9_-]{1,56}$/

const UNRESTRICTED_ACTIONS_WARNING =
  'Unrestricted actions: allowedActions is unset, so this agent may propose any active organization action.'

const RETRY_FULL_PATCH_REMINDER =
  'Rejected patches are not saved — resend the complete patch relative to the base draft, including all fields you intend to change.'

export interface AgentDraftCardDraft {
  slug: string
  label: string
  description: string
  agentType: AgentType
  resultKind: AuthoringResultKind
  instructions: string
  tools: string[]
  inheritedTools: string[]
  skills: string[]
  allowedActions: string[] | null
  facts: AgentFactView[]
  outcomeSchema: Record<string, unknown>
  defaultProvider: string | null
  defaultModel: string | null
  temperature: string
  maxOutputTokens: string
  preservedModelSettings?: Record<string, unknown>
  maxSteps: string
  sampleInputText: string
  requiredFeaturesText: string
}

export interface AgentDraftCardPayload {
  organizationId: string
  /** Server-stamped ISO-8601 timestamp when `author_propose_draft` produced this card. */
  generatedAt: string
  isPatch: boolean
  changedFields: string[]
  summary: string
  gaps: string[]
  warnings: string[]
  draft: AgentDraftCardDraft
}

/**
 * Strict Zod schema for validating persisted `agent_orchestrator:draft-card`
 * UI parts before hydration or server-side patch merging. Uses the full Save
 * limits from `data/validators.ts` (`label` 1–160, `description` 0–4,000) so
 * valid existing Edit-mode agents hydrate cleanly even when their label or
 * description exceeds the tighter model-input authoring caps.
 */
export const agentDraftCardPayloadSchema = z.object({
  organizationId: z.string().min(1).max(128),
  generatedAt: z
    .string()
    .datetime({ offset: true })
    .refine((value) => Number.isFinite(Date.parse(value)), 'Invalid generatedAt timestamp'),
  isPatch: z.boolean(),
  changedFields: z.array(z.string().min(1).max(64)).max(32),
  summary: z.string().trim().min(1).max(600),
  gaps: z.array(z.string().trim().min(1).max(240)).max(12),
  warnings: z.array(z.string().trim().min(1).max(400)).max(20),
  draft: z.object({
    slug: agentDefinitionSlugSchema,
    label: z.string().trim().min(1).max(160),
    description: z.string().trim().max(4000),
    agentType: agentTypeSchema,
    resultKind: agentDefinitionResultKindSchema,
    instructions: z.string().min(1).max(AGENT_DEFINITION_MAX_INSTRUCTIONS_CHARS),
    tools: z.array(z.string().trim().min(1).max(160)).max(AGENT_DEFINITION_MAX_TOOLS),
    inheritedTools: z.array(z.string().trim().min(1).max(160)).max(AGENT_DEFINITION_MAX_TOOLS * 2),
    skills: z.array(z.string().trim().min(1).max(160)).max(AGENT_DEFINITION_MAX_SKILLS),
    allowedActions: z
      .array(z.string().trim().min(1).max(160))
      .max(AGENT_DEFINITION_MAX_ALLOWED_ACTIONS)
      .nullable(),
    facts: z.array(agentFactSchema).max(AGENT_DEFINITION_MAX_FACTS),
    outcomeSchema: z.record(z.string(), z.unknown()),
    defaultProvider: z.string().trim().min(1).max(64).nullable(),
    defaultModel: z.string().trim().min(1).max(160).nullable(),
    temperature: z.string().max(32),
    maxOutputTokens: z.string().max(32),
    preservedModelSettings: z.record(z.string(), z.unknown()).optional(),
    maxSteps: z.string().max(32),
    sampleInputText: z.string().max(AGENT_DEFINITION_MAX_SAMPLE_INPUT_BYTES * 2),
    requiredFeaturesText: z.string().max(4000),
  }),
})

export interface AuthoringBaseDraftData {
  slug: string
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
}

export type TruncatableAuthoringField = 'instructions' | 'sampleInput' | 'outcomeSchema'

export interface AuthoringBaseDraft {
  source: 'conversation' | 'database'
  draft: AuthoringBaseDraftData
  truncatedFields: TruncatableAuthoringField[]
}

type RbacServiceLike = {
  loadAcl?: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<{ isSuperAdmin: boolean; features: string[]; organizations?: string[] | null }>
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function safeJsonStringify(value: unknown): string | null {
  try {
    const serialized = JSON.stringify(value)
    return serialized === undefined ? null : serialized
  } catch {
    return null
  }
}

function measureJsonBytes(value: unknown): number | null {
  const serialized = safeJsonStringify(value)
  if (serialized === null) return null
  return Buffer.byteLength(serialized, 'utf8')
}

export function extractPreservedModelSettings(
  modelSettings: Record<string, unknown> | null | undefined,
): Record<string, unknown> | undefined {
  if (!isPlainRecord(modelSettings)) return undefined
  const preserved: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(modelSettings)) {
    if (key === 'temperature' || key === 'maxOutputTokens') continue
    if (value !== undefined) preserved[key] = value
  }
  return Object.keys(preserved).length > 0 ? preserved : undefined
}

export function computeTruncatedFields(draft: AuthoringBaseDraftData): TruncatableAuthoringField[] {
  const truncated: TruncatableAuthoringField[] = []
  if (draft.instructions.length > INSTRUCTIONS_PREVIEW_CAP) {
    truncated.push('instructions')
  }
  if (draft.sampleInput !== null && draft.sampleInput !== undefined) {
    const serializedSample = safeJsonStringify(draft.sampleInput)
    if (serializedSample !== null && serializedSample.length > SAMPLE_INPUT_PREVIEW_CAP) {
      truncated.push('sampleInput')
    }
  }
  const serializedSchema = safeJsonStringify(draft.outcomeSchema)
  if (serializedSchema !== null && serializedSchema.length > OUTCOME_SCHEMA_PREVIEW_CAP) {
    truncated.push('outcomeSchema')
  }
  return truncated
}

/**
 * Verifies single-organization membership (`isOrganizationAccessAllowed`) AND
 * `agent_orchestrator.agents.author` via `rbacService.loadAcl`. Fail-closed:
 * returns `null` when scope/identity is missing or any check fails.
 */
export async function resolveAuthorizedAuthoringCaller(params: {
  container: AwilixContainer
  tenantId: string | null | undefined
  organizationId: string | null | undefined
  userId: string | null | undefined
}): Promise<CallerAclSnapshot | null> {
  if (!params.tenantId || !params.organizationId || !params.userId) return null
  let rbac: RbacServiceLike | null = null
  try {
    rbac = params.container.resolve<RbacServiceLike>('rbacService', { allowUnregistered: true }) ?? null
  } catch {
    return null
  }
  if (!rbac || typeof rbac.loadAcl !== 'function') return null
  try {
    const acl = await rbac.loadAcl(params.userId, {
      tenantId: params.tenantId,
      organizationId: params.organizationId,
    })
    if (!acl) return null
    const isSuperAdmin = acl.isSuperAdmin === true
    const features = Array.isArray(acl.features) ? acl.features : []
    // Fail closed: only an explicit `null` means unrestricted org scope;
    // omitted/malformed `organizations` defaults to `[]` (no org access).
    const allowedOrganizations =
      acl.organizations === null
        ? null
        : Array.isArray(acl.organizations)
          ? acl.organizations
          : []
    if (
      !isOrganizationAccessAllowed({
        isSuperAdmin,
        allowedOrganizationIds: allowedOrganizations,
        targetOrganizationId: params.organizationId,
      })
    ) {
      return null
    }
    if (
      !authorizeFeatures([AGENTS_AUTHOR_FEATURE], {
        grantedFeatures: features,
        unrestricted: isSuperAdmin,
      })
    ) {
      return null
    }
    return { isSuperAdmin, features }
  } catch (error) {
    reportAuthoringFallbackError(error, 'agent_orchestrator.authoring_resolve_caller_acl_failed')
    return null
  }
}

/**
 * Converts a Zod-validated `AgentDraftCardPayload` into typed `AuthoringBaseDraftData`.
 * Returns `null` if numeric string fields are out of bounds or non-empty `sampleInputText`
 * is invalid JSON or exceeds size caps — causing callers to skip the malformed card.
 */
export function cardPayloadToBaseDraft(
  payload: AgentDraftCardPayload,
): AuthoringBaseDraftData | null {
  const { draft } = payload

  const modelSettings: Record<string, unknown> = isPlainRecord(draft.preservedModelSettings)
    ? { ...draft.preservedModelSettings }
    : {}

  const tempTrimmed = draft.temperature.trim()
  if (tempTrimmed.length > 0) {
    const temp = Number(tempTrimmed)
    if (!Number.isFinite(temp) || temp < 0 || temp > 2) return null
    modelSettings.temperature = temp
  }

  const maxOutTrimmed = draft.maxOutputTokens.trim()
  if (maxOutTrimmed.length > 0) {
    const maxOut = Number(maxOutTrimmed)
    if (
      !Number.isFinite(maxOut) ||
      !Number.isInteger(maxOut) ||
      maxOut < 1 ||
      maxOut > AI_AGENT_HTTP_MAX_OUTPUT_TOKENS
    ) {
      return null
    }
    modelSettings.maxOutputTokens = maxOut
  }

  let maxSteps: number | null = null
  const maxStepsTrimmed = draft.maxSteps.trim()
  if (maxStepsTrimmed.length > 0) {
    const parsedSteps = Number(maxStepsTrimmed)
    if (
      !Number.isFinite(parsedSteps) ||
      !Number.isInteger(parsedSteps) ||
      parsedSteps < AGENT_DEFINITION_MIN_STEPS ||
      parsedSteps > AGENT_DEFINITION_MAX_STEPS
    ) {
      return null
    }
    maxSteps = parsedSteps
  }

  let sampleInput: unknown | null = null
  const sampleTrimmed = draft.sampleInputText.trim()
  if (sampleTrimmed.length > 0) {
    try {
      sampleInput = JSON.parse(sampleTrimmed)
    } catch {
      return null
    }
    const sampleBytes = measureJsonBytes(sampleInput)
    if (sampleBytes === null || sampleBytes > AGENT_DEFINITION_MAX_SAMPLE_INPUT_BYTES) {
      return null
    }
  }

  const schemaBytes = measureJsonBytes(draft.outcomeSchema)
  if (schemaBytes === null || schemaBytes > AGENT_DEFINITION_MAX_OUTCOME_SCHEMA_BYTES) {
    return null
  }

  const requiredFeatures = draft.requiredFeaturesText
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  if (requiredFeatures.length > AGENT_DEFINITION_MAX_REQUIRED_FEATURES) {
    return null
  }

  return {
    slug: draft.slug,
    label: draft.label,
    description: draft.description,
    agentType: draft.agentType,
    resultKind: draft.resultKind,
    instructions: draft.instructions,
    tools: [...draft.tools],
    skills: [...draft.skills],
    allowedActions: draft.allowedActions ? [...draft.allowedActions] : null,
    facts: draft.facts.length > 0 ? [...draft.facts] : null,
    outcomeSchema: { ...draft.outcomeSchema },
    defaultProvider: draft.defaultProvider,
    defaultModel: draft.defaultModel,
    modelSettings: Object.keys(modelSettings).length > 0 ? modelSettings : null,
    maxSteps,
    sampleInput,
    requiredFeatures:
      requiredFeatures.length > 0 ? requiredFeatures : [AGENT_DEFINITION_DEFAULT_REQUIRED_FEATURE],
  }
}

function dbRowToBaseDraftData(row: AgentDefinition): AuthoringBaseDraftData {
  return {
    slug: row.slug,
    label: row.label,
    description: row.description,
    agentType: row.agentType,
    resultKind: row.resultKind,
    instructions: row.instructions,
    tools: Array.isArray(row.tools) ? [...row.tools] : [],
    skills: Array.isArray(row.skills) ? [...row.skills] : [],
    allowedActions: Array.isArray(row.allowedActions) ? [...row.allowedActions] : null,
    facts: Array.isArray(row.facts) && row.facts.length > 0 ? ([...row.facts] as AgentFactView[]) : null,
    outcomeSchema: isPlainRecord(row.outcomeSchema) ? { ...row.outcomeSchema } : {},
    defaultProvider: row.defaultProvider ?? null,
    defaultModel: row.defaultModel ?? null,
    modelSettings: isPlainRecord(row.modelSettings) ? { ...row.modelSettings } : null,
    maxSteps: row.maxSteps ?? null,
    sampleInput: normalizeStoredSampleInput(row.sampleInput),
    requiredFeatures:
      Array.isArray(row.requiredFeatures) && row.requiredFeatures.length > 0
        ? [...row.requiredFeatures]
        : [AGENT_DEFINITION_DEFAULT_REQUIRED_FEATURE],
  }
}

function toTimestampMs(value: Date | string | null | undefined): number {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'string') return Date.parse(value)
  return Number.NaN
}

async function loadLatestDbAgentDefinition(params: {
  em: EntityManager
  tenantId: string
  organizationId: string
  existingAgentId: string
}): Promise<{ draft: AuthoringBaseDraftData; updatedAtMs: number } | null> {
  const scope = { tenantId: params.tenantId, organizationId: params.organizationId }
  const baseWhere = {
    tenantId: params.tenantId,
    organizationId: params.organizationId,
    agentId: params.existingAgentId,
    deletedAt: null,
  }

  let row = await findOneWithDecryption(
    params.em,
    AgentDefinition,
    { ...baseWhere, lifecycle: 'draft' },
    undefined,
    scope,
  )
  if (!row) {
    row = await findOneWithDecryption(
      params.em,
      AgentDefinition,
      { ...baseWhere, lifecycle: 'published' },
      undefined,
      scope,
    )
  }
  if (!row) {
    const archived = await findWithDecryption(
      params.em,
      AgentDefinition,
      { ...baseWhere, lifecycle: 'archived' },
      { orderBy: { version: 'DESC' }, limit: 1 },
      scope,
    )
    row = archived[0] ?? null
  }
  if (!row) return null
  return {
    draft: dbRowToBaseDraftData(row),
    updatedAtMs: toTimestampMs(row.updatedAt),
  }
}

async function loadLatestConversationCard(params: {
  container: AwilixContainer
  tenantId: string
  organizationId: string
  userId: string
  conversationId: string
  expectedSlug?: string
}): Promise<{ draft: AuthoringBaseDraftData; effectiveCardTime: number } | null> {
  const storage = createConversationStorage(params.container)
  const transcript = await storage.getTranscript(params.conversationId, {
    tenantId: params.tenantId,
    organizationId: params.organizationId,
    userId: params.userId,
  })
  if (!transcript) return null

  // Shared-conversation participants and managers are admitted by getById, so
  // enforce strict owner + agent binding here.
  if (
    transcript.conversation.ownerUserId !== params.userId ||
    transcript.conversation.agentId !== AGENT_AUTHOR_ID
  ) {
    return null
  }

  for (let i = transcript.messages.length - 1; i >= 0; i -= 1) {
    const message = transcript.messages[i]
    if (!message || message.role !== 'assistant' || !Array.isArray(message.uiParts)) continue
    const messageCreatedAtMs = toTimestampMs(message.createdAt)
    if (!Number.isFinite(messageCreatedAtMs)) continue

    for (let j = message.uiParts.length - 1; j >= 0; j -= 1) {
      const part = message.uiParts[j] as { componentId?: unknown; payload?: unknown } | null
      if (!part || part.componentId !== AGENT_DRAFT_CARD_COMPONENT_ID) continue
      const parsed = agentDraftCardPayloadSchema.safeParse(part.payload)
      if (!parsed.success) continue
      if (parsed.data.organizationId !== params.organizationId) continue
      if (params.expectedSlug && parsed.data.draft.slug !== params.expectedSlug) continue
      const baseDraft = cardPayloadToBaseDraft(parsed.data)
      if (!baseDraft) continue
      const generatedAtMs = Date.parse(parsed.data.generatedAt)
      if (!Number.isFinite(generatedAtMs)) continue
      return {
        draft: baseDraft,
        effectiveCardTime: Math.min(generatedAtMs, messageCreatedAtMs),
      }
    }
  }

  return null
}

export interface LoadAuthoringBaseDraftParams {
  container: AwilixContainer
  em: EntityManager
  tenantId: string | null | undefined
  organizationId: string | null | undefined
  userId: string | null | undefined
  conversationId?: string | null
  existingAgentId?: string | null
  callerAcl?: CallerAclSnapshot | null
}

/**
 * Shared server-side base-draft loader used identically by both
 * `hydrateAgentAuthoringPageContext` and `author_propose_draft`:
 * - Fail-closed on missing scope, unauthorized org, or missing `agent_orchestrator.agents.author`.
 * - In Edit mode (`existingAgentId` = `custom.<slug>`), compares
 *   `Math.min(Date.parse(payload.generatedAt), cardMessage.createdAt.getTime())`
 *   against `dbRow.updatedAt.getTime()` so any save/publish/conflict reload immediately
 *   promotes the DB row back to the authoritative base, while clamping against forged
 *   future `generatedAt` timestamps via conversation import.
 * - In New mode, returns the latest valid owner-scoped conversation card, or `null`.
 */
export async function loadAuthoringBaseDraft(
  params: LoadAuthoringBaseDraftParams,
): Promise<AuthoringBaseDraft | null> {
  if (!params.tenantId || !params.organizationId || !params.userId) return null

  const acl =
    params.callerAcl ??
    (await resolveAuthorizedAuthoringCaller({
      container: params.container,
      tenantId: params.tenantId,
      organizationId: params.organizationId,
      userId: params.userId,
    }))
  if (!acl) return null

  const validExistingAgentId =
    typeof params.existingAgentId === 'string' && CUSTOM_AGENT_ID_REGEX.test(params.existingAgentId)
      ? params.existingAgentId
      : null
  const expectedSlug = validExistingAgentId
    ? validExistingAgentId.slice(CUSTOM_AGENT_ID_PREFIX.length)
    : undefined

  const [dbCandidate, cardCandidate] = await Promise.all([
    validExistingAgentId
      ? loadLatestDbAgentDefinition({
          em: params.em,
          tenantId: params.tenantId,
          organizationId: params.organizationId,
          existingAgentId: validExistingAgentId,
        })
      : Promise.resolve(null),
    typeof params.conversationId === 'string' && params.conversationId.trim().length > 0
      ? loadLatestConversationCard({
          container: params.container,
          tenantId: params.tenantId,
          organizationId: params.organizationId,
          userId: params.userId,
          conversationId: params.conversationId.trim(),
          expectedSlug,
        }).catch((error) => {
          if (!(error instanceof AiChatConversationAccessError)) {
            reportAuthoringFallbackError(
              error,
              'agent_orchestrator.authoring_load_conversation_card_failed',
            )
          }
          return null
        })
      : Promise.resolve(null),
  ])

  if (dbCandidate) {
    if (
      cardCandidate &&
      Number.isFinite(cardCandidate.effectiveCardTime) &&
      Number.isFinite(dbCandidate.updatedAtMs) &&
      cardCandidate.effectiveCardTime > dbCandidate.updatedAtMs
    ) {
      return {
        source: 'conversation',
        draft: cardCandidate.draft,
        truncatedFields: computeTruncatedFields(cardCandidate.draft),
      }
    }
    return {
      source: 'database',
      draft: dbCandidate.draft,
      truncatedFields: computeTruncatedFields(dbCandidate.draft),
    }
  }

  if (validExistingAgentId) {
    return null
  }

  if (cardCandidate) {
    return {
      source: 'conversation',
      draft: cardCandidate.draft,
      truncatedFields: computeTruncatedFields(cardCandidate.draft),
    }
  }

  return null
}

// ---------------------------------------------------------------------------
// Tool 1: agent_orchestrator.author_inspect_catalog
// ---------------------------------------------------------------------------

export const authorInspectCatalogInputSchema = z.object({
  query: z
    .string()
    .max(120)
    .optional()
    .describe('Optional keyword filter across tools, skills, and allowedActions.'),
  moduleId: z.string().max(64).optional().describe('Optional module filter for tools.'),
})

const UNFILTERED_TOOL_CAP = 40
const UNFILTERED_SKILL_CAP = 20
const UNFILTERED_ACTION_CAP = 40
const FILTERED_TOOL_CAP = 60
const FILTERED_SKILL_CAP = 30
const FILTERED_ACTION_CAP = 50
const FILTERED_DESCRIPTION_CAP = 160

function truncateDescription(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length <= FILTERED_DESCRIPTION_CAP) return trimmed
  return `${trimmed.slice(0, FILTERED_DESCRIPTION_CAP - 1)}…`
}

function matchesKeyword(needle: string, ...fields: Array<string | undefined>): boolean {
  for (const field of fields) {
    if (field && field.toLowerCase().includes(needle)) return true
  }
  return false
}

export const authorInspectCatalogTool: AiToolDefinition = {
  name: AUTHOR_INSPECT_CATALOG_TOOL_ID,
  displayName: 'Inspect agent authoring catalog',
  description:
    'Inspect the caller-permitted read-only tools, skills, workflow-safe allowedActions, and allowlisted LLM providers/models available for UI-defined agents in the active organization. Always call this before proposing tool, skill, action, or model IDs.',
  inputSchema: authorInspectCatalogInputSchema,
  requiredFeatures: [AGENTS_AUTHOR_FEATURE],
  isMutation: false,
  tags: ['read', 'agent_orchestrator', 'authoring'],
  async handler(rawInput, ctx: McpToolContext) {
    const parsedInput = authorInspectCatalogInputSchema.safeParse(rawInput ?? {})
    if (!parsedInput.success) {
      const issues = parsedInput.error.issues.map(
        (issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`,
      )
      return {
        ok: false as const,
        code: 'validation_error',
        error: `Invalid catalog filter: ${issues.join('; ')}`,
      }
    }
    const input = parsedInput.data
    if (!ctx.tenantId || !ctx.organizationId || !ctx.userId) {
      return {
        ok: false as const,
        code: 'organization_scope_required',
        error: 'A single active organization scope and authenticated user are required to inspect the authoring catalog.',
      }
    }

    const container = ctx.container as unknown as AwilixContainer
    const callerAcl = await resolveAuthorizedAuthoringCaller({
      container,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      userId: ctx.userId,
    })
    if (!callerAcl) {
      return {
        ok: false as const,
        code: 'organization_scope_required',
        error: 'Caller is not authorized to author agents in the active organization.',
      }
    }

    // Forked read-only EM isolates concurrent authoring queries from the caller's identity map.
    const em = (container.resolve('em') as EntityManager).fork()
    const catalog = await loadAuthoringCatalog({
      container,
      em,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      callerAcl,
    })

    const queryNeedle = input.query?.trim().toLowerCase() || ''
    const moduleNeedle = input.moduleId?.trim().toLowerCase() || ''
    const isFiltered = queryNeedle.length > 0 || moduleNeedle.length > 0

    const availableModules = Array.from(new Set(catalog.tools.map((tool) => tool.moduleId))).sort((a, b) =>
      a.localeCompare(b),
    )

    const filteredTools = catalog.tools.filter((tool) => {
      if (moduleNeedle && tool.moduleId.toLowerCase() !== moduleNeedle) return false
      if (queryNeedle && !matchesKeyword(queryNeedle, tool.id, tool.label, tool.description, tool.moduleId)) {
        return false
      }
      return true
    })

    const filteredSkills = catalog.skills.filter((skill) => {
      if (queryNeedle && !matchesKeyword(queryNeedle, skill.id, skill.label, skill.description)) {
        return false
      }
      return true
    })

    const filteredActions = catalog.allowedActions.filter((action) => {
      if (queryNeedle && !matchesKeyword(queryNeedle, action.id, action.label)) {
        return false
      }
      return true
    })

    const toolCap = isFiltered ? FILTERED_TOOL_CAP : UNFILTERED_TOOL_CAP
    const skillCap = isFiltered ? FILTERED_SKILL_CAP : UNFILTERED_SKILL_CAP
    const actionCap = isFiltered ? FILTERED_ACTION_CAP : UNFILTERED_ACTION_CAP

    const truncated =
      filteredTools.length > toolCap ||
      filteredSkills.length > skillCap ||
      filteredActions.length > actionCap

    const tools = filteredTools.slice(0, toolCap).map((tool) =>
      isFiltered
        ? {
            id: tool.id,
            moduleId: tool.moduleId,
            label: tool.label,
            description: truncateDescription(tool.description),
          }
        : {
            id: tool.id,
            moduleId: tool.moduleId,
            label: tool.label,
          },
    )

    const skills = filteredSkills.slice(0, skillCap).map((skill) =>
      isFiltered
        ? {
            id: skill.id,
            label: skill.label,
            description: truncateDescription(skill.description),
            tools: skill.tools,
          }
        : {
            id: skill.id,
            label: skill.label,
            tools: skill.tools,
          },
    )

    const allowedActions = filteredActions.slice(0, actionCap).map((action) => ({
      id: action.id,
      kind: action.kind,
      label: action.label,
      risk: action.risk,
    }))

    return {
      ok: true as const,
      tools,
      skills,
      allowedActions,
      providers: catalog.providers,
      resolvedDefault: catalog.resolvedDefault ?? null,
      availableModules,
      totalCounts: {
        tools: filteredTools.length,
        skills: filteredSkills.length,
        allowedActions: filteredActions.length,
      },
      truncated,
    }
  },
}

// ---------------------------------------------------------------------------
// Tool 2: agent_orchestrator.author_propose_draft
// ---------------------------------------------------------------------------

export const authorProposeDraftInputSchema = z.object({
  summary: z.string().trim().min(1).max(600),
  gaps: z.array(z.string().trim().min(1).max(240)).max(12).default([]),
  existingAgentId: z
    .string()
    .regex(CUSTOM_AGENT_ID_REGEX)
    .optional(),
  confirmOverwriteTruncatedFields: z.boolean().optional(),
  draft: z.object({
    slug: z.string().trim().min(2).max(57).optional(),
    label: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().min(1).max(500).optional(),
    agentType: agentTypeSchema.optional(),
    resultKind: agentDefinitionResultKindSchema.optional(),
    instructions: z.string().trim().min(1).max(AGENT_DEFINITION_MAX_INSTRUCTIONS_CHARS).optional(),
    tools: z.array(z.string().trim().min(1).max(160)).max(AGENT_DEFINITION_MAX_TOOLS).optional(),
    skills: z.array(z.string().trim().min(1).max(160)).max(AGENT_DEFINITION_MAX_SKILLS).optional(),
    allowedActions: z
      .array(z.string().trim().min(1).max(160))
      .max(AGENT_DEFINITION_MAX_ALLOWED_ACTIONS)
      .nullable()
      .optional(),
    outcomeSchema: z.record(z.string(), z.unknown()).optional(),
    proposalPayloadSchema: z.record(z.string(), z.unknown()).optional(),
    facts: z.array(agentFactSchema).max(AGENT_DEFINITION_MAX_FACTS).nullable().optional(),
    defaultProvider: z.string().trim().min(1).max(64).nullable().optional(),
    defaultModel: z.string().trim().min(1).max(160).nullable().optional(),
    temperature: z.number().min(0).max(2).nullable().optional(),
    maxOutputTokens: z.number().int().min(1).max(AI_AGENT_HTTP_MAX_OUTPUT_TOKENS).nullable().optional(),
    maxSteps: z.number().int().min(AGENT_DEFINITION_MIN_STEPS).max(AGENT_DEFINITION_MAX_STEPS).nullable().optional(),
    sampleInput: z.unknown().nullable().optional(),
    requiredFeatures: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(160)
          .regex(AGENT_REQUIRED_FEATURE_PATTERN, 'Invalid ACL feature id format'),
      )
      .max(AGENT_DEFINITION_MAX_REQUIRED_FEATURES)
      .optional(),
  }),
})

export type AuthorProposeDraftInput = z.infer<typeof authorProposeDraftInputSchema>

function formatValidationFailureForLlm(params: {
  code: string
  message: string
  fieldErrors?: Record<string, string[]>
  missingFeatures?: string[]
}): {
  ok: false
  code: string
  error: string
  fieldErrors?: Record<string, string[]>
  missingFeatures?: string[]
} {
  const lines: string[] = []
  if (params.fieldErrors && Object.keys(params.fieldErrors).length > 0) {
    for (const [field, messages] of Object.entries(params.fieldErrors)) {
      lines.push(`- ${field}: ${messages.join('; ')}`)
    }
  } else if (params.missingFeatures && params.missingFeatures.length > 0) {
    lines.push(`- missingFeatures: ${params.missingFeatures.join(', ')}`)
  } else if (params.message.trim().length > 0) {
    lines.push(`- ${params.message.trim()}`)
  }

  const header =
    lines.length > 0
      ? `Validation failed (${params.code}):\n${lines.join('\n')}`
      : `Validation failed (${params.code}): ${params.message}`

  return {
    ok: false,
    code: params.code,
    error: `${header}\n${RETRY_FULL_PATCH_REMINDER}`,
    ...(params.fieldErrors && Object.keys(params.fieldErrors).length > 0
      ? { fieldErrors: params.fieldErrors }
      : {}),
    ...(params.missingFeatures && params.missingFeatures.length > 0
      ? { missingFeatures: params.missingFeatures }
      : {}),
  }
}

function isValidProposalPayloadSchema(schema: Record<string, unknown>): boolean {
  if (!isPlainRecord(schema)) return false
  if (schema.type !== 'object') return false
  if (schema.nullable === true) return false
  if (!isPlainRecord(schema.properties)) return false
  return Object.keys(schema.properties).length > 0
}

function jsonEqual(left: unknown, right: unknown): boolean {
  return safeJsonStringify(left) === safeJsonStringify(right)
}

function computeChangedFields(
  base: AuthoringBaseDraftData | null,
  merged: AuthoringBaseDraftData,
): string[] {
  if (!base) return []
  const changed: string[] = []
  const check = (name: string, a: unknown, b: unknown) => {
    if (!jsonEqual(a, b)) changed.push(name)
  }
  check('slug', base.slug, merged.slug)
  check('label', base.label, merged.label)
  check('description', base.description, merged.description)
  check('agentType', base.agentType, merged.agentType)
  check('resultKind', base.resultKind, merged.resultKind)
  check('instructions', base.instructions, merged.instructions)
  check('tools', base.tools, merged.tools)
  check('skills', base.skills, merged.skills)
  check('allowedActions', base.allowedActions, merged.allowedActions)
  check('facts', base.facts, merged.facts)
  check('outcomeSchema', base.outcomeSchema, merged.outcomeSchema)
  check('defaultProvider', base.defaultProvider, merged.defaultProvider)
  check('defaultModel', base.defaultModel, merged.defaultModel)
  check('modelSettings', base.modelSettings, merged.modelSettings)
  check('maxSteps', base.maxSteps, merged.maxSteps)
  check('sampleInput', base.sampleInput, merged.sampleInput)
  check('requiredFeatures', base.requiredFeatures, merged.requiredFeatures)
  return changed
}

export function buildDraftCardPayload(params: {
  organizationId: string
  generatedAt?: string
  isPatch: boolean
  changedFields: string[]
  summary: string
  gaps: string[]
  warnings: string[]
  merged: AuthoringBaseDraftData
  inheritedTools: string[]
}): AgentDraftCardPayload {
  const ms = params.merged.modelSettings ?? {}
  const preservedModelSettings = extractPreservedModelSettings(params.merged.modelSettings)
  const temperature = typeof ms.temperature === 'number' ? String(ms.temperature) : ''
  const maxOutputTokens = typeof ms.maxOutputTokens === 'number' ? String(ms.maxOutputTokens) : ''

  return {
    organizationId: params.organizationId,
    generatedAt: params.generatedAt ?? new Date().toISOString(),
    isPatch: params.isPatch,
    changedFields: params.changedFields,
    summary: params.summary,
    gaps: params.gaps,
    warnings: params.warnings,
    draft: {
      slug: params.merged.slug,
      label: params.merged.label,
      description: params.merged.description,
      agentType: params.merged.agentType,
      resultKind: params.merged.resultKind,
      instructions: params.merged.instructions,
      tools: [...params.merged.tools],
      inheritedTools: [...params.inheritedTools],
      skills: [...params.merged.skills],
      allowedActions: params.merged.allowedActions ? [...params.merged.allowedActions] : null,
      facts: params.merged.facts ? [...params.merged.facts] : [],
      outcomeSchema: params.merged.outcomeSchema,
      defaultProvider: params.merged.defaultProvider,
      defaultModel: params.merged.defaultModel,
      temperature,
      maxOutputTokens,
      ...(preservedModelSettings ? { preservedModelSettings } : {}),
      maxSteps: params.merged.maxSteps != null ? String(params.merged.maxSteps) : '',
      sampleInputText: (() => {
        if (params.merged.sampleInput == null) return ''
        const pretty = JSON.stringify(params.merged.sampleInput, null, 2)
        if (pretty.length <= AGENT_DEFINITION_MAX_SAMPLE_INPUT_BYTES * 2) return pretty
        return JSON.stringify(params.merged.sampleInput)
      })(),
      requiredFeaturesText: params.merged.requiredFeatures.join(', '),
    },
  }
}

export const authorProposeDraftTool: AiToolDefinition = {
  name: AUTHOR_PROPOSE_DRAFT_TOOL_ID,
  displayName: 'Propose validated agent draft',
  description:
    'Validate a full UI-defined agent draft (or partial patch over the current base draft in Edit mode or follow-up New turns) through the server-side compiler, ACL anti-escalation, and allowlist pipeline, then emit an inline preview card for the operator to review and apply to the form. Never persists to the database.',
  inputSchema: authorProposeDraftInputSchema,
  requiredFeatures: [AGENTS_AUTHOR_FEATURE],
  isMutation: false,
  tags: ['read', 'agent_orchestrator', 'authoring'],
  async handler(rawInput, ctx: McpToolContext) {
    const parsedInput = authorProposeDraftInputSchema.safeParse(rawInput)
    if (!parsedInput.success) {
      const fieldErrors: Record<string, string[]> = {}
      for (const issue of parsedInput.error.issues) {
        const key = issue.path.join('.') || 'draft'
        if (!fieldErrors[key]) fieldErrors[key] = []
        fieldErrors[key].push(issue.message)
      }
      return formatValidationFailureForLlm({
        code: 'validation_error',
        message: 'Invalid draft payload',
        fieldErrors,
      })
    }

    const input = parsedInput.data
    if (!ctx.tenantId || !ctx.organizationId || !ctx.userId) {
      return {
        ok: false as const,
        code: 'organization_scope_required',
        error: 'A single active organization scope and authenticated user are required to propose an agent draft.',
      }
    }

    const container = ctx.container as unknown as AwilixContainer
    const callerAcl = await resolveAuthorizedAuthoringCaller({
      container,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      userId: ctx.userId,
    })
    if (!callerAcl) {
      return {
        ok: false as const,
        code: 'organization_scope_required',
        error: 'Caller is not authorized to author agents in the active organization.',
      }
    }

    // Forked read-only EM isolates concurrent authoring queries from the caller's identity map.
    const em = (container.resolve('em') as EntityManager).fork()

    // 1. Resolve base draft (conversation card or DB row) using existing ctx.sessionId (= conversationId).
    const base = await loadAuthoringBaseDraft({
      container,
      em,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      userId: ctx.userId,
      conversationId: ctx.sessionId ?? null,
      existingAgentId: input.existingAgentId,
      callerAcl,
    })

    if (input.existingAgentId && !base) {
      return formatValidationFailureForLlm({
        code: 'agent_definition_not_found',
        message: `Agent definition "${input.existingAgentId}" was not found in the active organization`,
        fieldErrors: {
          existingAgentId: [
            `Agent "${input.existingAgentId}" does not exist or is no longer accessible in the active organization.`,
          ],
        },
      })
    }

    const patch = input.draft

    // 2. Require full creation fields when no base exists.
    if (!base) {
      const missingFieldErrors: Record<string, string[]> = {}
      const resolvedSlug = input.existingAgentId
        ? input.existingAgentId.slice(CUSTOM_AGENT_ID_PREFIX.length)
        : patch.slug
      if (!resolvedSlug) missingFieldErrors.slug = ['Required when creating a new agent draft']
      if (!patch.label) missingFieldErrors.label = ['Required when creating a new agent draft']
      if (!patch.description) missingFieldErrors.description = ['Required when creating a new agent draft']
      if (!patch.agentType) missingFieldErrors.agentType = ['Required when creating a new agent draft']
      if (!patch.resultKind) missingFieldErrors.resultKind = ['Required when creating a new agent draft']
      if (!patch.instructions) missingFieldErrors.instructions = ['Required when creating a new agent draft']
      if (Object.keys(missingFieldErrors).length > 0) {
        return formatValidationFailureForLlm({
          code: 'missing_required_fields',
          message: 'Missing required fields for a new agent draft',
          fieldErrors: missingFieldErrors,
        })
      }
    }

    // 3. Truncation safety guard (when patching a base with truncated fields).
    if (base && input.confirmOverwriteTruncatedFields !== true) {
      const blockedFields: string[] = []
      if (base.truncatedFields.includes('instructions') && patch.instructions !== undefined) {
        blockedFields.push('instructions')
      }
      if (base.truncatedFields.includes('sampleInput') && patch.sampleInput !== undefined) {
        blockedFields.push('sampleInput')
      }
      if (
        base.truncatedFields.includes('outcomeSchema') &&
        (patch.outcomeSchema !== undefined || patch.proposalPayloadSchema !== undefined)
      ) {
        blockedFields.push('outcomeSchema')
      }
      if (blockedFields.length > 0) {
        const fieldErrors: Record<string, string[]> = {}
        for (const field of blockedFields) {
          fieldErrors[field] = [
            'this field was truncated in context; omit it to keep the existing content unchanged, or pass confirmOverwriteTruncatedFields: true only if the user explicitly asked to rewrite it.',
          ]
        }
        return formatValidationFailureForLlm({
          code: 'truncated_field_overwrite_blocked',
          message: `Overwriting truncated field(s) requires confirmOverwriteTruncatedFields: true (${blockedFields.join(', ')})`,
          fieldErrors,
        })
      }
    }

    // 4. Resolve canonical slug & create-mode collision check.
    const slug = input.existingAgentId
      ? input.existingAgentId.slice(CUSTOM_AGENT_ID_PREFIX.length)
      : (patch.slug ?? base?.draft.slug ?? '').trim()

    if (!AGENT_DEFINITION_SLUG_REGEX.test(slug)) {
      return formatValidationFailureForLlm({
        code: 'agent_definition_invalid_slug',
        message: 'Invalid slug format',
        fieldErrors: {
          slug: ['Must start with a lowercase letter and contain 2–57 lowercase letters, digits, underscores, or hyphens'],
        },
      })
    }

    if (!input.existingAgentId) {
      const existingCount = await em.count(AgentDefinition, {
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
        agentId: `${CUSTOM_AGENT_ID_PREFIX}${slug}`,
        deletedAt: null,
      })
      if (existingCount > 0) {
        return formatValidationFailureForLlm({
          code: 'agent_definition_slug_exists',
          message: `An agent with slug "${slug}" already exists in this organization`,
          fieldErrors: {
            slug: [`Agent "${CUSTOM_AGENT_ID_PREFIX}${slug}" already exists; choose a different slug`],
          },
        })
      }
    }

    // 5. Merge scalar & list fields.
    const baseDraft = base?.draft ?? null
    const label = patch.label !== undefined ? patch.label : (baseDraft?.label ?? '')
    const description = patch.description !== undefined ? patch.description : (baseDraft?.description ?? '')
    const agentType = patch.agentType !== undefined ? patch.agentType : (baseDraft?.agentType ?? 'researcher')
    const resultKind: AuthoringResultKind =
      patch.resultKind !== undefined ? patch.resultKind : (baseDraft?.resultKind ?? 'research')
    const instructions =
      patch.instructions !== undefined ? patch.instructions : (baseDraft?.instructions ?? '')

    const skills = Array.from(
      new Set((patch.skills !== undefined ? patch.skills : (baseDraft?.skills ?? [])).map((s) => s.trim()).filter(Boolean)),
    )

    // Load skills so inherited tools can be deduplicated from direct `tools[]`.
    if (skills.length > 0) {
      await ensureSkillsLoaded()
    }
    const inheritedToolSet = new Set<string>()
    for (const skillId of skills) {
      const skill = getSkillEntry(skillId)
      if (skill) {
        for (const toolId of skill.tools) {
          inheritedToolSet.add(toolId)
        }
      }
    }
    const inheritedTools = Array.from(inheritedToolSet)

    const rawTools = patch.tools !== undefined ? patch.tools : (baseDraft?.tools ?? [])
    const tools = Array.from(
      new Set(rawTools.map((t) => t.trim()).filter((t) => t.length > 0 && !inheritedToolSet.has(t))),
    )

    // 6. Validate sampleInput byte cap.
    const sampleInput =
      patch.sampleInput !== undefined ? patch.sampleInput : (baseDraft?.sampleInput ?? null)
    if (sampleInput !== null && sampleInput !== undefined) {
      const sampleBytes = measureJsonBytes(sampleInput)
      if (sampleBytes === null || sampleBytes > AGENT_DEFINITION_MAX_SAMPLE_INPUT_BYTES) {
        return formatValidationFailureForLlm({
          code: 'agent_definition_invalid_sample_input',
          message: `sampleInput exceeds ${AGENT_DEFINITION_MAX_SAMPLE_INPUT_BYTES} bytes`,
          fieldErrors: {
            sampleInput: [`Must be valid JSON within ${AGENT_DEFINITION_MAX_SAMPLE_INPUT_BYTES} bytes`],
          },
        })
      }
    }

    // 7. Normalize allowedActions, facts, and outcomeSchema by effective resultKind.
    const warnings: string[] = []
    let allowedActions: string[] | null
    let facts: AgentFactView[] | null
    let outcomeSchema: Record<string, unknown>

    if (resultKind === 'research') {
      if (patch.proposalPayloadSchema !== undefined) {
        return formatValidationFailureForLlm({
          code: 'agent_definition_invalid_outcome_schema',
          message: 'proposalPayloadSchema is not allowed for research agents',
          fieldErrors: {
            proposalPayloadSchema: [
              'proposalPayloadSchema is only valid when resultKind is "proposal"; use outcomeSchema for "research" agents.',
            ],
          },
        })
      }
      if (
        Array.isArray(patch.allowedActions) &&
        patch.allowedActions.some((action) => action.trim().length > 0)
      ) {
        return formatValidationFailureForLlm({
          code: 'agent_definition_allowed_actions_not_permitted',
          message: 'allowedActions is not allowed for research agents',
          fieldErrors: {
            allowedActions: [
              'allowedActions is only valid when resultKind is "proposal"; omit allowedActions or pass null/[] for "research" agents.',
            ],
          },
        })
      }
      allowedActions = null
      facts = null
      if (patch.outcomeSchema !== undefined) {
        outcomeSchema = patch.outcomeSchema
      } else if (!baseDraft || baseDraft.resultKind === 'proposal') {
        outcomeSchema = defaultResearchSchema()
      } else {
        outcomeSchema = baseDraft.outcomeSchema
      }
    } else {
      const rawAllowedActions =
        patch.allowedActions !== undefined
          ? patch.allowedActions
          : baseDraft?.resultKind === 'proposal'
            ? baseDraft.allowedActions
            : null
      if (Array.isArray(rawAllowedActions)) {
        const cleaned = Array.from(new Set(rawAllowedActions.map((a) => a.trim()).filter(Boolean)))
        allowedActions = cleaned.length > 0 ? cleaned : null
      } else {
        allowedActions = null
      }

      if (allowedActions === null) {
        warnings.push(UNRESTRICTED_ACTIONS_WARNING)
      }

      facts =
        patch.facts !== undefined
          ? patch.facts && patch.facts.length > 0
            ? [...patch.facts]
            : null
          : baseDraft?.facts ?? null

      if (patch.proposalPayloadSchema !== undefined) {
        if (!isValidProposalPayloadSchema(patch.proposalPayloadSchema)) {
          return formatValidationFailureForLlm({
            code: 'agent_definition_invalid_outcome_schema',
            message: 'Invalid proposalPayloadSchema',
            fieldErrors: {
              proposalPayloadSchema: [
                'Must be a non-nullable object schema with type: "object" and a non-empty properties map.',
              ],
            },
          })
        }
        outcomeSchema = buildManagedProposalSchema(patch.proposalPayloadSchema, allowedActions ?? [])
      } else if (patch.outcomeSchema !== undefined) {
        outcomeSchema = patch.outcomeSchema
      } else if (!baseDraft || baseDraft.resultKind !== 'proposal') {
        outcomeSchema = buildManagedProposalSchema({}, allowedActions ?? [])
      } else if (patch.allowedActions !== undefined) {
        outcomeSchema = updateProposalAllowedActions(baseDraft.outcomeSchema, allowedActions ?? [])
      } else {
        outcomeSchema = baseDraft.outcomeSchema
      }
    }

    // 8. Merge provider/model, modelSettings, maxSteps, requiredFeatures.
    const defaultProvider =
      patch.defaultProvider !== undefined ? patch.defaultProvider : (baseDraft?.defaultProvider ?? null)
    const providerChanged =
      patch.defaultProvider !== undefined && patch.defaultProvider !== (baseDraft?.defaultProvider ?? null)
    const defaultModel =
      patch.defaultModel !== undefined
        ? patch.defaultModel
        : patch.defaultProvider === null || providerChanged
          ? null
          : (baseDraft?.defaultModel ?? null)

    const mergedModelSettings: Record<string, unknown> = isPlainRecord(baseDraft?.modelSettings)
      ? { ...baseDraft.modelSettings }
      : {}
    if (patch.temperature !== undefined) {
      if (patch.temperature === null) delete mergedModelSettings.temperature
      else mergedModelSettings.temperature = patch.temperature
    }
    if (patch.maxOutputTokens !== undefined) {
      if (patch.maxOutputTokens === null) delete mergedModelSettings.maxOutputTokens
      else mergedModelSettings.maxOutputTokens = patch.maxOutputTokens
    }
    const modelSettings = Object.keys(mergedModelSettings).length > 0 ? mergedModelSettings : null

    const maxSteps =
      patch.maxSteps !== undefined ? patch.maxSteps : (baseDraft?.maxSteps ?? null)

    const requiredFeatures =
      patch.requiredFeatures !== undefined
        ? Array.from(new Set(patch.requiredFeatures.map((f) => f.trim()).filter(Boolean)))
        : baseDraft
          ? [...baseDraft.requiredFeatures]
          : [AGENT_DEFINITION_DEFAULT_REQUIRED_FEATURE]

    // 9. Validate through the full server-side compile + allowlist + ACL anti-escalation pipeline.
    let compiled
    try {
      compiled = await validateAndCompileAgentDefinition({
        container,
        em,
        auth: null,
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
        callerAcl,
        input: {
          slug,
          label,
          description,
          agentType,
          resultKind,
          instructions,
          tools,
          skills,
          allowedActions,
          facts,
          outcomeSchema,
          defaultProvider,
          defaultModel,
          modelSettings,
          maxSteps,
          sampleInput,
          requiredFeatures,
        },
      })
    } catch (error) {
      if (error instanceof CrudHttpError) {
        const body = (error.body ?? {}) as {
          code?: unknown
          error?: unknown
          fieldErrors?: unknown
          missingFeatures?: unknown
        }
        const code = typeof body.code === 'string' && body.code.length > 0 ? body.code : 'validation_error'
        const message = typeof body.error === 'string' && body.error.length > 0 ? body.error : error.message
        const fieldErrors = isPlainRecord(body.fieldErrors)
          ? (body.fieldErrors as Record<string, string[]>)
          : undefined
        const missingFeatures = Array.isArray(body.missingFeatures)
          ? body.missingFeatures.filter((item): item is string => typeof item === 'string')
          : undefined
        return formatValidationFailureForLlm({
          code,
          message,
          fieldErrors,
          missingFeatures,
        })
      }
      throw error
    }

    const effectiveRequiredFeatures =
      compiled.entry.requiredFeatures && compiled.entry.requiredFeatures.length > 0
        ? [...compiled.entry.requiredFeatures]
        : [AGENT_DEFINITION_DEFAULT_REQUIRED_FEATURE]

    const merged: AuthoringBaseDraftData = {
      slug,
      label,
      description,
      agentType,
      resultKind,
      instructions,
      tools,
      skills,
      allowedActions,
      facts,
      outcomeSchema,
      defaultProvider,
      defaultModel,
      modelSettings,
      maxSteps,
      sampleInput,
      requiredFeatures: effectiveRequiredFeatures,
    }

    const isPatch = baseDraft !== null
    const changedFields = computeChangedFields(baseDraft, merged)
    const payload = buildDraftCardPayload({
      organizationId: ctx.organizationId,
      isPatch,
      changedFields,
      summary: input.summary,
      gaps: input.gaps,
      warnings,
      merged,
      inheritedTools,
    })

    if (ctx.uiParts) {
      ctx.uiParts.enqueue({
        componentId: AGENT_DRAFT_CARD_COMPONENT_ID,
        payload,
      })
      return {
        ok: true as const,
        isPatch,
        changedFields,
        summary: input.summary,
        gaps: input.gaps,
        warnings,
        uiPartEmitted: true as const,
      }
    }

    return {
      ok: true as const,
      isPatch,
      changedFields,
      summary: input.summary,
      gaps: input.gaps,
      warnings,
      uiPartEmitted: false as const,
      draft: payload.draft,
    }
  },
}

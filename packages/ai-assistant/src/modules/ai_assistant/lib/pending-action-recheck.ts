/**
 * Pending-action re-check contract (spec §9.4 / Step 5.8).
 *
 * The operator presses "Confirm" on a `mutation-preview-card`. The server
 * MUST re-verify every invariant before executing the wrapped tool — the
 * pending row was created at propose-time and agents / policies / record
 * versions can all drift between then and confirm. This module is the
 * single source of truth for that contract.
 *
 * The individual `check*` helpers are exported independently so the Step
 * 5.8 unit suite can exercise each guard in isolation. The orchestrator
 * {@link runPendingActionRechecks} stops at the first failure and returns
 * a structured denial the route turns into a JSON error envelope.
 *
 * This module is pure aside from DB reads; the caller owns the transaction
 * boundary. The Step 5.9 cancel route reuses {@link checkStatusAndExpiry}.
 */
import { isDeepStrictEqual } from 'node:util'
import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Attachment } from '@open-mercato/core/modules/attachments/data/entities'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { AiAgentDefinition } from './ai-agent-definition'
import type { AiToolDefinition, McpToolContext } from './types'
import type { AiPendingAction } from '../data/entities'
import {
  AI_RAW_TOOL_AGENT_ID,
  type AiPendingActionFailedRecord,
  type AiPendingActionRecordDiff,
  type AiPendingActionStatus,
} from './pending-action-types'
import { resolveEffectiveMutationPolicy } from './agent-policy'
import { hasRequiredFeatures } from './auth'
import {
  isToolExposed,
  resolveMcpExposureConfig,
  type McpEffectivePolicyContext,
  type McpExposureConfig,
} from './mcp-exposure'
import { resolveLiveToolMutationMode } from './mcp-tool-policies'
import { resolveAttachmentAccessDeniedMessage, resolveToolFeaturesDeniedMessage } from './pending-action-messages'
import type { AiAgentMutationPolicy } from './ai-agent-definition'
import { matchesPreviewedValues, resolvePreviewFieldDiff } from './prepare-mutation'
import { readToolAttachmentIds } from './tool-input'
import {
  planPendingActionExecution,
  hasNarrowablePendingActionInput,
  resolvePendingActionBatchMessages,
  type PendingActionExecutionPlan,
} from './pending-action-batch'
import { filterAttachmentRowsByOwnerAccess, type AttachmentOwnerAccessRow } from './attachment-owner-access'
import { resolveAttachmentAllowedOrganizationIds } from './attachment-parts'

export type PendingActionRecheckCode =
  | 'invalid_status'
  | 'expired'
  | 'agent_unknown'
  | 'agent_features_denied'
  | 'tool_not_whitelisted'
  | 'tool_features_denied'
  | 'read_only_agent'
  | 'attachment_cross_tenant'
  | 'attachment_access_denied'
  | 'stale_version'
  | 'schema_drift'
  | 'tool_not_exposed'
  | 'approver_features_denied'
  | 'requester_revoked'
  | 'requester_features_denied'

export interface PendingActionRecheckOkResult {
  ok: true
  /**
   * Per-record stale list for batch mutations when only some records were
   * stale. Present only when the batch path produced a partial-stale set;
   * the caller should persist these via `repo.setStatus(..., { failedRecords })`
   * and proceed with the remaining records.
   */
  failedRecords?: AiPendingActionFailedRecord[]
}

export interface PendingActionRecheckFailResult {
  ok: false
  status: number
  code: PendingActionRecheckCode
  message: string
  extra?: Record<string, unknown>
}

export type PendingActionRecheckResult =
  | PendingActionRecheckOkResult
  | PendingActionRecheckFailResult

type PendingActionConfirmationRecheckResult =
  | (PendingActionRecheckOkResult & {
      executionPlan: Extract<PendingActionExecutionPlan, { kind: 'run' }>
    })
  | PendingActionRecheckFailResult

export interface PendingActionAuthContext {
  tenantId: string
  organizationId: string | null
  userId: string
  userFeatures: string[]
  isSuperAdmin: boolean
  /**
   * Optional DI container used by `checkRecordVersion` to hand the tool's
   * `loadBeforeRecord` resolver an `McpToolContext`.
   */
  container?: import('awilix').AwilixContainer
  em?: EntityManager
}

export interface PendingActionRecheckInput {
  action: AiPendingAction
  agent: AiAgentDefinition | null | undefined
  tool: AiToolDefinition | null | undefined
  ctx: PendingActionAuthContext
  /** Explicit clock for deterministic tests. */
  now?: Date
  /**
   * Optional tenant-scoped mutation-policy downgrade resolved by the caller
   * (Step 5.4). Missing / null → agent's code-declared policy stands alone.
   */
  mutationPolicyOverride?: AiAgentMutationPolicy | null
  /**
   * Exposure config used for raw MCP / tools-api rows. Defaults to the app
   * process's config resolved from `process.env`.
   */
  exposureConfig?: McpExposureConfig
}

/**
 * True for rows queued by a raw MCP / `/tools/execute` mutation call (Step
 * 3.3). These rows carry the synthetic {@link AI_RAW_TOOL_AGENT_ID} and skip
 * the agent guards in favour of the raw-tool guards below.
 */
export function isRawToolPendingAction(action: AiPendingAction): boolean {
  return (action.channel ?? 'agent') !== 'agent' && action.agentId === AI_RAW_TOOL_AGENT_ID
}

/**
 * Guards 3 + 2: pending action is still in `pending` and has not expired.
 * Returns a structured 409 on mismatch. Reused by the cancel route (which
 * only runs 1-3 of the re-check list).
 */
export function checkStatusAndExpiry(
  action: AiPendingAction,
  options: { now?: Date } = {},
): PendingActionRecheckResult {
  const now = options.now ?? new Date()
  if (action.status !== 'pending') {
    return {
      ok: false,
      status: 409,
      code: 'invalid_status',
      message: `Pending action is in status "${action.status}"; expected "pending".`,
    }
  }
  const expiresAt =
    action.expiresAt instanceof Date ? action.expiresAt : new Date(action.expiresAt)
  if (expiresAt.getTime() <= now.getTime()) {
    return {
      ok: false,
      status: 409,
      code: 'expired',
      message: 'Pending action has expired. The model must re-propose the mutation.',
    }
  }
  return { ok: true }
}

/**
 * Guard 4: the agent is still registered AND the caller still carries the
 * agent's `requiredFeatures`. Missing agent → 404. Missing features → 403.
 */
export function checkAgentAndFeatures(
  agent: AiAgentDefinition | null | undefined,
  ctx: PendingActionAuthContext,
): PendingActionRecheckResult {
  if (!agent) {
    return {
      ok: false,
      status: 404,
      code: 'agent_unknown',
      message: 'Agent is no longer registered.',
    }
  }
  const required = agent.requiredFeatures ?? []
  if (!hasRequiredFeatures(required, ctx.userFeatures, ctx.isSuperAdmin)) {
    return {
      ok: false,
      status: 403,
      code: 'agent_features_denied',
      message: `Caller lacks one of the agent's required features: ${required.join(', ')}`,
    }
  }
  return { ok: true }
}

/**
 * Guards 5 + 6: effective mutation policy still allows mutation, AND the
 * tool is still whitelisted + still declared `isMutation: true`. Read-only
 * policy or whitelist drop → 403.
 */
export function checkToolWhitelist(
  agent: AiAgentDefinition,
  tool: AiToolDefinition | null | undefined,
  action: AiPendingAction,
  options: { mutationPolicyOverride?: AiAgentMutationPolicy | null } = {},
): PendingActionRecheckResult {
  if (!tool) {
    return {
      ok: false,
      status: 403,
      code: 'tool_not_whitelisted',
      message: `Tool "${action.toolName}" is not registered.`,
    }
  }
  if (!agent.allowedTools.includes(tool.name) || tool.isMutation !== true) {
    return {
      ok: false,
      status: 403,
      code: 'tool_not_whitelisted',
      message: `Tool "${tool.name}" is no longer whitelisted as a mutation tool for agent "${agent.id}".`,
    }
  }
  const effective = resolveEffectiveMutationPolicy(
    agent.mutationPolicy,
    options.mutationPolicyOverride ?? null,
    agent.id,
  )
  if (effective === 'read-only') {
    return {
      ok: false,
      status: 403,
      code: 'read_only_agent',
      message: `Agent "${agent.id}" effective mutationPolicy=read-only; mutation tool "${tool.name}" cannot be executed.`,
    }
  }
  return { ok: true }
}

/**
 * Raw-tool guard: the tool is still registered, still a mutation tool, and
 * still exposed by the app process's MCP exposure config (and optional live
 * tenant/organization per-tool policy).
 */
export function checkRawToolExposure(
  tool: AiToolDefinition | null | undefined,
  action: AiPendingAction,
  exposureConfig: McpExposureConfig,
  policy?: McpEffectivePolicyContext,
): PendingActionRecheckResult {
  if (!tool || tool.isMutation !== true || !isToolExposed(tool, exposureConfig, policy)) {
    return {
      ok: false,
      status: 403,
      code: 'tool_not_exposed',
      message: `Tool "${action.toolName}" is no longer exposed as a mutation tool.`,
    }
  }
  return { ok: true }
}

/**
 * Raw-tool guard: the approver holds every `requiredFeatures` entry of the
 * tool they are about to execute under their own identity.
 */
export function checkApproverToolFeatures(
  tool: AiToolDefinition,
  ctx: PendingActionAuthContext,
): PendingActionRecheckResult {
  const required = tool.requiredFeatures ?? []
  if (!hasRequiredFeatures(required, ctx.userFeatures, ctx.isSuperAdmin)) {
    return {
      ok: false,
      status: 403,
      code: 'approver_features_denied',
      message: `Approver lacks one of the tool's required features: ${required.join(', ')}`,
    }
  }
  return { ok: true }
}

function requesterRevoked(message: string): PendingActionRecheckFailResult {
  return { ok: false, status: 403, code: 'requester_revoked', message }
}

function requesterFeaturesDenied(required: string[]): PendingActionRecheckFailResult {
  return {
    ok: false,
    status: 403,
    code: 'requester_features_denied',
    message: `Requester no longer holds one of the tool's required features: ${required.join(', ')}`,
  }
}

/**
 * Raw-tool guard: the requester is still valid. When the row was queued
 * through an API key, the key must still exist, not be deleted and not be
 * expired. The requester's ACL (the API key ACL, else the creator user's
 * ACL) must still cover the tool's `requiredFeatures`.
 */
export async function checkRawToolRequester(
  action: AiPendingAction,
  tool: AiToolDefinition,
  ctx: PendingActionAuthContext,
  options: { now?: Date } = {},
): Promise<PendingActionRecheckResult> {
  const now = options.now ?? new Date()
  const container = ctx.container
  const em = ctx.em ?? (container ? container.resolve<EntityManager>('em') : undefined)
  let rbacService: RbacService | null = null
  try {
    rbacService = container ? container.resolve<RbacService>('rbacService') : null
  } catch {
    rbacService = null
  }
  const required = tool.requiredFeatures ?? []
  const apiKeyId = action.apiKeyId ?? null
  let principalId = action.createdByUserId
  let aclScope = { tenantId: action.tenantId, organizationId: action.organizationId ?? null }
  if (action.createdByUserId && !action.createdByUserId.startsWith('api_key:')) {
    if (!em) return requesterRevoked('The requester is unavailable.')
    const user = await findOneWithDecryption(em, User, {
      id: action.createdByUserId, tenantId: action.tenantId, deletedAt: null, isConfirmed: true,
    }, { refresh: true }, aclScope)
    if (!user || user.id !== action.createdByUserId) return requesterRevoked('The requester is unavailable.')
  }
  if (apiKeyId) {
    if (!em) return requesterRevoked('API key validity check requires an EntityManager.')
    const apiKey = await findOneWithDecryption<ApiKey>(
      em,
      ApiKey,
      { id: apiKeyId, tenantId: action.tenantId, organizationId: action.organizationId ?? null, deletedAt: null },
      { refresh: true },
      { tenantId: action.tenantId, organizationId: action.organizationId ?? null },
    )
    if (!apiKey || apiKey.deletedAt || (apiKey.tenantId ?? null) !== action.tenantId || (apiKey.organizationId ?? null) !== (action.organizationId ?? null)) {
      return requesterRevoked('The API key that requested this action no longer exists.')
    }
    if (apiKey.expiresAt && new Date(apiKey.expiresAt).getTime() <= now.getTime()) {
      return requesterRevoked('The API key that requested this action has expired.')
    }
    principalId = `api_key:${apiKey.id}`
    aclScope = { tenantId: apiKey.tenantId ?? action.tenantId, organizationId: apiKey.organizationId ?? null }
  }
  if (!principalId) return requesterRevoked('The requester of this action is unknown.')
  if (!rbacService) return requesterFeaturesDenied(required)
  const requesterAcl = await rbacService.loadAcl(principalId, aclScope)
  if (!hasRequiredFeatures(required, requesterAcl.features, requesterAcl.isSuperAdmin)) {
    return requesterFeaturesDenied(required)
  }
  return { ok: true }
}

/**
 * Guard 6b: the caller still carries every `requiredFeatures` entry of the
 * tool. The agent features alone are not enough: a mutation tool usually
 * needs a stronger feature than the agent that proposes it. Missing → 403.
 */
export async function checkToolFeatures(
  tool: AiToolDefinition,
  ctx: PendingActionAuthContext,
): Promise<PendingActionRecheckResult> {
  const required = tool.requiredFeatures ?? []
  if (!hasRequiredFeatures(required, ctx.userFeatures, ctx.isSuperAdmin)) {
    return {
      ok: false,
      status: 403,
      code: 'tool_features_denied',
      message: await resolveToolFeaturesDeniedMessage(required),
    }
  }
  return { ok: true }
}

/**
 * Guard 7: every attachment id referenced by the pending row belongs to the
 * caller's tenant/org. Any cross-tenant id short-circuits with 403 — we do
 * not leak which specific id was rejected.
 */
export async function checkAttachmentScope(
  action: AiPendingAction,
  ctx: PendingActionAuthContext,
): Promise<PendingActionRecheckResult> {
  const ids = Array.isArray(action.attachmentIds) ? action.attachmentIds : []
  if (ids.length === 0) return { ok: true }
  const em = ctx.em
  if (!em) {
    return {
      ok: false,
      status: 500,
      code: 'attachment_cross_tenant',
      message: 'Attachment scope check requires an EntityManager.',
    }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = (await findWithDecryption<any>(
    em,
    Attachment as any,
    { id: { $in: ids } } as any,
    {},
    { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
  )) as Array<{ id: string; tenantId?: string | null; organizationId?: string | null }>
  if (rows.length !== ids.length) {
    return {
      ok: false,
      status: 403,
      code: 'attachment_cross_tenant',
      message: 'One or more attachments are not accessible to the caller.',
    }
  }
  const allowedOrganizationIds = await resolveAttachmentAllowedOrganizationIds({
    container: ctx.container,
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
    userId: ctx.userId,
    isSuperAdmin: ctx.isSuperAdmin,
  })
  const allowedOrganizationSet = Array.isArray(allowedOrganizationIds)
    ? new Set(allowedOrganizationIds)
    : null
  if (allowedOrganizationSet !== null && allowedOrganizationSet.size === 0) {
    return {
      ok: false,
      status: 403,
      code: 'attachment_cross_tenant',
      message: 'One or more attachments belong to a different organization.',
    }
  }
  for (const row of rows) {
    if ((row.tenantId ?? null) !== ctx.tenantId) {
      return {
        ok: false,
        status: 403,
        code: 'attachment_cross_tenant',
        message: 'One or more attachments belong to a different tenant.',
      }
    }
    if (ctx.organizationId !== null && row.organizationId && row.organizationId !== ctx.organizationId) {
      return {
        ok: false,
        status: 403,
        code: 'attachment_cross_tenant',
        message: 'One or more attachments belong to a different organization.',
      }
    }
    if (
      allowedOrganizationSet !== null &&
      (!row.organizationId || !allowedOrganizationSet.has(row.organizationId))
    ) {
      return {
        ok: false,
        status: 403,
        code: 'attachment_cross_tenant',
        message: 'One or more attachments belong to a different organization.',
      }
    }
  }
  const { denied } = await filterAttachmentRowsByOwnerAccess(
    {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      userId: ctx.userId,
      isSuperAdmin: ctx.isSuperAdmin,
      container: ctx.container,
      em,
    },
    rows as unknown as AttachmentOwnerAccessRow[],
    'read',
  )
  if (denied.length > 0) {
    return {
      ok: false,
      status: 403,
      code: 'attachment_access_denied',
      message: await resolveAttachmentAccessDeniedMessage(),
    }
  }
  return { ok: true }
}

async function refusePlan(staleRecordIds: string[]): Promise<PendingActionRecheckFailResult> {
  const { batchNotApplicable } = await resolvePendingActionBatchMessages()
  return {
    ok: false,
    status: 412,
    code: 'stale_version',
    message: batchNotApplicable,
    extra: { staleRecords: staleRecordIds },
  }
}

export function recheckPendingActionToolInput(
  action: AiPendingAction,
  tool: AiToolDefinition,
): { ok: true; toolInput: unknown } | PendingActionRecheckFailResult {
  const storedInput = action.normalizedInput ?? {}
  const parseResult = tool.inputSchema.safeParse(storedInput)
  if (!parseResult.success) {
    return {
      ok: false,
      status: 412,
      code: 'schema_drift',
      message: 'Pending input no longer satisfies the tool schema.',
      extra: { issues: parseResult.error.issues },
    }
  }

  // Raw-tool rows already contain the parsed output used for their preview.
  // Keep that durable value after the drift check, which can apply a transform again.
  return { ok: true, toolInput: isRawToolPendingAction(action) ? storedInput : parseResult.data }
}

export function restorePendingActionHandlerInput(
  action: AiPendingAction,
  tool: AiToolDefinition,
  plan: Extract<PendingActionExecutionPlan, { kind: 'run' }>,
  toolInput: unknown,
  failedRecords: AiPendingActionFailedRecord[] | null | undefined,
): typeof plan | null {
  if (isRawToolPendingAction(action) || tool.approvalInput === 'parsed') return plan

  const storedInput = action.normalizedInput ?? {}
  if (plan.input === toolInput) return { ...plan, input: storedInput }

  const submittedPlan = planPendingActionExecution(action, tool, failedRecords, storedInput)
  if (submittedPlan.kind === 'refuse') return null
  const parsed = tool.inputSchema.safeParse(submittedPlan.input)
  if (!parsed.success || !isDeepStrictEqual(parsed.data, plan.input)) return null
  return { ...plan, input: submittedPlan.input }
}

/**
 * Guard 8: check schema drift and compare the current records with their
 * captured identities and versions. Batch execution can proceed only with
 * the approved records that survived the recheck.
 */
export async function checkRecordVersion(
  action: AiPendingAction,
  tool: AiToolDefinition,
  ctx: PendingActionAuthContext,
): Promise<PendingActionRecheckResult> {
  const checkedInput = recheckPendingActionToolInput(action, tool)
  if (!checkedInput.ok) return checkedInput
  return toPublicRecheckResult(await checkConfirmationRecords(action, tool, ctx, checkedInput.toolInput))
}

async function refuseChangedPreview(): Promise<PendingActionRecheckFailResult> {
  const { translate } = await resolveTranslations()
  return {
    ok: false,
    status: 412,
    code: 'schema_drift',
    message: translate(
      'ai_assistant.chat.mutation_cards.confirmation.schemaDriftBody',
      'The tool input or preview changed. Cancel this proposal, then ask the assistant to re-propose the change.',
    ),
  }
}

async function checkConfirmationRecords(
  action: AiPendingAction,
  tool: AiToolDefinition,
  ctx: PendingActionAuthContext,
  toolInput: unknown,
): Promise<PendingActionConfirmationRecheckResult> {
  const handlerContext = { ...toHandlerContext(ctx), tool }
  const verifyPreviewValues = !isRawToolPendingAction(action)
  const resolverInput = verifyPreviewValues && tool.approvalInput !== 'parsed'
    ? action.normalizedInput ?? {}
    : toolInput

  const records = Array.isArray(action.records) ? action.records : null
  if (records && records.length > 0) {
    if (!tool.loadBeforeRecords) {
      return refusePlan(records.map((record) => record.recordId))
    }
    const currentRows = await tool.loadBeforeRecords(resolverInput as never, handlerContext)
    const currentById = new Map((currentRows ?? []).map((row) => [row.recordId, row]))
    const approvedById = new Map(records.map((record) => [record.recordId, record]))
    if (!hasNarrowablePendingActionInput(toolInput) && (
      Array.from(currentById.keys()).some((recordId) => !approvedById.has(recordId))
    )) return refuseChangedPreview()
    const messages = await resolvePendingActionBatchMessages()
    const stale: AiPendingActionFailedRecord[] = []
    for (const record of records as AiPendingActionRecordDiff[]) {
      const current = currentById.get(record.recordId)
      const captured = record.recordVersion ?? null
      if (current === undefined) {
        stale.push({
          recordId: record.recordId,
          error: { code: 'stale_version', message: messages.recordMissing },
        })
        continue
      }
      if (captured !== null && current.recordVersion !== captured) {
        stale.push({
          recordId: record.recordId,
          error: { code: 'stale_version', message: messages.recordStale },
        })
      }
    }
    if (stale.length === records.length) {
      return {
        ok: false,
        status: 412,
        code: 'stale_version',
        message: messages.allRecordsStale,
        extra: { staleRecords: stale.map((entry) => entry.recordId) },
      }
    }
    const plan = planPendingActionExecution(action, tool, stale, toolInput)
    if (plan.kind === 'refuse') return refusePlan(plan.staleRecordIds)
    const previewChanged = verifyPreviewValues && plan.recordIds?.some((recordId) => {
      const approved = approvedById.get(recordId)
      const current = currentById.get(recordId)
      return Array.isArray(approved?.fieldDiff) && current && !matchesPreviewedValues(
        approved.fieldDiff,
        resolvePreviewFieldDiff(current, plan.input, recordId),
      )
    })
    if (previewChanged) return refuseChangedPreview()
    if (stale.length > 0) {
      return { ok: true, failedRecords: stale, executionPlan: plan }
    }
    return { ok: true, executionPlan: plan }
  }

  const plan = planPendingActionExecution(action, tool, null, toolInput)
  if (plan.kind === 'refuse') return refusePlan(plan.staleRecordIds)

  if (!tool.loadBeforeRecord) {
    if (action.targetRecordId != null || action.recordVersion != null || action.fieldDiff?.length) {
      return refuseChangedPreview()
    }
    return { ok: true, executionPlan: plan }
  }
  let before
  try {
    before = await tool.loadBeforeRecord(resolverInput as never, handlerContext)
  } catch (error) {
    // Targets can disappear or become unavailable between preview and
    // confirmation. Do not expose the resolver's diagnostic or execute it.
    if (!isCrudHttpError(error) || ![403, 404, 409, 410, 412, 422].includes(error.status)) throw error
    return {
      ok: false,
      status: 412,
      code: 'stale_version',
      message: (await resolvePendingActionBatchMessages()).singleRecordStale,
      extra: { recordId: action.targetRecordId },
    }
  }
  const targetRecordId = action.targetRecordId
  const captured = action.recordVersion ?? null
  const identityChanged = targetRecordId && before?.recordId !== targetRecordId
  const versionChanged = (captured !== null || targetRecordId != null) && (before?.recordVersion ?? null) !== captured
  if (identityChanged || versionChanged) {
    return {
      ok: false,
      status: 412,
      code: 'stale_version',
      message: (await resolvePendingActionBatchMessages()).singleRecordStale,
      extra: { recordId: targetRecordId ?? before?.recordId },
    }
  }
  if (verifyPreviewValues && before && Array.isArray(action.fieldDiff) && !matchesPreviewedValues(
    action.fieldDiff,
    resolvePreviewFieldDiff(before, toolInput),
  )) {
    return refuseChangedPreview()
  }
  return { ok: true, executionPlan: plan }
}

async function checkConfirmationInputAndRecords(
  action: AiPendingAction,
  tool: AiToolDefinition,
  ctx: PendingActionAuthContext,
): Promise<PendingActionConfirmationRecheckResult> {
  const attachmentCheck = await checkAttachmentScope(action, ctx)
  if (!attachmentCheck.ok) return attachmentCheck

  const checkedInput = recheckPendingActionToolInput(action, tool)
  if (!checkedInput.ok) return checkedInput

  const storedIds = new Set(Array.isArray(action.attachmentIds) ? action.attachmentIds : [])
  const effectiveIds = new Set(readToolAttachmentIds(checkedInput.toolInput))
  const additionalIds = Array.from(effectiveIds).filter((id) => !storedIds.has(id))
  if (additionalIds.length > 0) {
    const effectiveCheck = await checkAttachmentScope({ ...action, attachmentIds: additionalIds }, ctx)
    if (!effectiveCheck.ok) return effectiveCheck
  }

  const checkedRecords = await checkConfirmationRecords(action, tool, ctx, checkedInput.toolInput)
  if (!checkedRecords.ok) return checkedRecords
  const executionPlan = restorePendingActionHandlerInput(
    action,
    tool,
    checkedRecords.executionPlan,
    checkedInput.toolInput,
    checkedRecords.failedRecords,
  )
  if (!executionPlan) return refuseChangedPreview()
  return { ...checkedRecords, executionPlan }
}

function toHandlerContext(ctx: PendingActionAuthContext): McpToolContext {
  return {
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
    userId: ctx.userId,
    container: ctx.container as never,
    userFeatures: ctx.userFeatures,
    isSuperAdmin: ctx.isSuperAdmin,
  }
}

/**
 * Orchestrator: runs every guard in spec §9.4 order and returns the first
 * failure. Callers receive either `{ ok: true, failedRecords? }` — where a
 * non-empty `failedRecords` indicates a partial-stale batch that should
 * proceed with the non-stale subset — or `{ ok: false, status, code, ... }`
 * ready to serialize as an HTTP error envelope.
 */
export async function runPendingActionRechecks(
  input: PendingActionRecheckInput,
): Promise<PendingActionRecheckResult> {
  return toPublicRecheckResult(await runPendingActionConfirmationRechecks(input))
}

function toPublicRecheckResult(
  result: PendingActionConfirmationRecheckResult,
): PendingActionRecheckResult {
  if (!result.ok) return result
  return result.failedRecords ? { ok: true, failedRecords: result.failedRecords } : { ok: true }
}

export async function runPendingActionConfirmationRechecks(
  input: PendingActionRecheckInput,
): Promise<PendingActionConfirmationRecheckResult> {
  const { action, agent, tool, ctx, now, mutationPolicyOverride } = input

  const statusCheck = checkStatusAndExpiry(action, { now })
  if (!statusCheck.ok) return statusCheck

  if (isRawToolPendingAction(action)) {
    return runRawToolRechecks(input)
  }

  const agentCheck = checkAgentAndFeatures(agent, ctx)
  if (!agentCheck.ok) return agentCheck

  const whitelistCheck = checkToolWhitelist(agent!, tool, action, {
    mutationPolicyOverride: mutationPolicyOverride ?? null,
  })
  if (!whitelistCheck.ok) return whitelistCheck

  const toolFeaturesCheck = await checkToolFeatures(tool!, ctx)
  if (!toolFeaturesCheck.ok) return toolFeaturesCheck

  if ((action.channel ?? 'agent') !== 'agent') {
    const exposureConfig = input.exposureConfig ?? resolveMcpExposureConfig(process.env, {})
    const live = await resolveLiveToolMutationMode(ctx.container ?? ctx.em, tool!, {
      tenantId: action.tenantId,
      organizationId: action.organizationId ?? null,
      envConfig: exposureConfig,
    })
    if (!live.ok || live.resolved?.effective === 'deny') {
      return {
        ok: false,
        status: 403,
        code: 'tool_not_exposed',
        message: `Tool "${action.toolName}" is no longer exposed as a mutation tool.`,
      }
    }
    const requesterCheck = await checkRawToolRequester(action, tool!, ctx, { now })
    if (!requesterCheck.ok) return requesterCheck
  }

  return checkConfirmationInputAndRecords(action, tool!, ctx)
}

async function runRawToolRechecks(
  input: PendingActionRecheckInput,
): Promise<PendingActionConfirmationRecheckResult> {
  const { action, tool, ctx, now } = input
  const exposureConfig = input.exposureConfig ?? resolveMcpExposureConfig(process.env, {})

  let livePolicy: McpEffectivePolicyContext | undefined
  let effectiveExposureConfig = exposureConfig
  if (tool && tool.isMutation === true) {
    const live = await resolveLiveToolMutationMode(ctx.container ?? ctx.em, tool, {
      tenantId: action.tenantId,
      organizationId: action.organizationId ?? null,
      envConfig: exposureConfig,
    })
    livePolicy = live.policy
    effectiveExposureConfig = live.policy.envConfig
  }

  const exposureCheck = checkRawToolExposure(tool, action, effectiveExposureConfig, livePolicy)
  if (!exposureCheck.ok) return exposureCheck

  const approverCheck = checkApproverToolFeatures(tool!, ctx)
  if (!approverCheck.ok) return approverCheck

  const requesterCheck = await checkRawToolRequester(action, tool!, ctx, { now })
  if (!requesterCheck.ok) return requesterCheck

  return checkConfirmationInputAndRecords(action, tool!, ctx)
}

/**
 * Test-only helper shadowed here to let the route unit tests assert the
 * exhaustive set of codes without importing each guard individually.
 */
export const PENDING_ACTION_RECHECK_CODES: ReadonlyArray<PendingActionRecheckCode> = [
  'invalid_status',
  'expired',
  'agent_unknown',
  'agent_features_denied',
  'tool_not_whitelisted',
  'tool_features_denied',
  'read_only_agent',
  'attachment_cross_tenant',
  'attachment_access_denied',
  'stale_version',
  'schema_drift',
  'tool_not_exposed',
  'approver_features_denied',
  'requester_revoked',
  'requester_features_denied',
]

export function isPendingActionRecheckCode(
  value: unknown,
): value is PendingActionRecheckCode {
  return typeof value === 'string' && (PENDING_ACTION_RECHECK_CODES as readonly string[]).includes(value)
}

export type { AiPendingActionFailedRecord } from './pending-action-types'

export type PendingActionRecheckStatus = AiPendingActionStatus

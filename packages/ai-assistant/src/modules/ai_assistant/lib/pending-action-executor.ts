/**
 * Pending-action executor (spec §9.4, Step 5.8).
 *
 * Transitions an `AiPendingAction` from `pending → confirmed → executing`,
 * invokes the wrapped tool handler, and records the outcome. Isolated from
 * the HTTP route so the unit suite can exercise the state-machine +
 * event-emission + idempotency guarantees without constructing a
 * `NextRequest`.
 *
 * Atomicity:
 * - The `pending → confirmed` and `confirmed → executing` transitions go
 *   through the repository's `em.transactional` boundary. If the process
 *   crashes between steps, the unresolved claim remains in place until
 *   the outcome can be reconciled.
 * - The tool handler itself runs OUTSIDE the repo transaction so that a
 *   long-running write does not hold an `ai_pending_actions` row lock.
 *   The handler's own transaction boundary (typically a command) is the
 *   unit of atomicity for the underlying data change.
 */
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { AiPendingActionStateError } from './pending-action-types'
import { z } from 'zod'
import { withAuditCorrelation } from '@open-mercato/shared/lib/commands/auditCorrelationScope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { AiPendingActionRepository } from '../data/repositories/AiPendingActionRepository'
import type { AiPendingAction } from '../data/entities'
import { emitAiAssistantEvent } from '../events'
import type { AiActionConfirmedPayload } from '../events'
import type { AiAgentDefinition } from './ai-agent-definition'
import type { AiToolDefinition, McpToolContext } from './types'
import {
  clearPendingActionNotifications,
  isPendingActionNotifiable,
} from './pending-action-notify'
import { hasRequiredFeatures } from './auth'
import {
  resolvePendingActionAlreadyResolvedMessage,
  resolvePendingActionExecutionFailedMessage,
  resolvePendingActionExecutionStillActiveMessage,
  resolveToolFeaturesDeniedMessage,
} from './pending-action-messages'
import {
  AiPendingActionExecutionActiveError,
  runWithInProcessPendingActionExecutionLease,
} from './pending-action-execution-lease'
import { recheckPendingActionToolInput, restorePendingActionHandlerInput } from './pending-action-recheck'
import type {
  AiPendingActionExecutionResult,
  AiPendingActionFailedRecord,
} from './pending-action-types'
import {
  planPendingActionExecution,
  resolvePendingActionBatchMessages,
  toDuplicateDroppedFailedRecords,
  toNotPreviewedFailedRecords,
  type PendingActionExecutionPlan,
} from './pending-action-batch'

const logger = createLogger('ai_assistant')

export interface PendingActionExecuteContext {
  tenantId: string
  organizationId: string | null
  userId: string
  userFeatures: string[]
  isSuperAdmin: boolean
  container: import('awilix').AwilixContainer
}

export interface PendingActionExecuteInput {
  action: AiPendingAction
  /** Null for raw MCP / tools-api rows, which carry no registered agent. */
  agent: AiAgentDefinition | null
  tool: AiToolDefinition
  ctx: PendingActionExecuteContext
  /** Carried over from the re-check; written onto the row with status=confirmed. */
  failedRecords?: AiPendingActionFailedRecord[] | null
  repo?: AiPendingActionRepository
  /**
   * Injection seam for unit tests. When omitted, emission is routed via
   * the typed `emitAiAssistantEvent` helper (the normal production path).
   * When supplied, the raw bus is used directly — kept for legacy tests
   * that assert on the bus call surface.
   */
  emitEvent?: (
    eventId: 'ai.action.confirmed',
    payload: AiActionConfirmedPayload,
  ) => Promise<void>
  now?: Date
}

export interface PendingActionExecuteOk {
  ok: true
  action: AiPendingAction
  executionResult: AiPendingActionExecutionResult
}

export interface PendingActionExecuteFail {
  ok: false
  action: AiPendingAction
  executionResult: AiPendingActionExecutionResult
  /** The underlying error — the route translates into a 200 with `executionResult.error` set. */
  cause: unknown
}

export type PendingActionExecuteResult = PendingActionExecuteOk | PendingActionExecuteFail

const CONFIRMED_EVENT_ID = 'ai.action.confirmed' as const
const WORKFLOW_DRY_RUN_TOOL = 'workflows.start_test_run'
const workflowInstanceIdSchema = z.uuid()

type ConfirmedEmitter = (
  eventId: 'ai.action.confirmed',
  payload: AiActionConfirmedPayload,
) => Promise<void>

const defaultConfirmedEmitter: ConfirmedEmitter = async (eventId, payload) => {
  await emitAiAssistantEvent(eventId, payload as unknown as Record<string, unknown>, { persistent: true, ...organizationEventScope(payload) })
}

async function emitConfirmed(
  emitter: ConfirmedEmitter,
  payload: AiActionConfirmedPayload,
): Promise<void> {
  try {
    await emitter(CONFIRMED_EVENT_ID, payload)
  } catch (error) {
    logger.warn('Failed to emit pending-action event', { eventId: CONFIRMED_EVENT_ID, err: error })
  }
}

function normalizeExecutionResult(
  source: Record<string, unknown> | null,
  toolName: string,
): AiPendingActionExecutionResult {
  if (!source) return {}
  const result: AiPendingActionExecutionResult = {}
  if (typeof source.recordId === 'string') result.recordId = source.recordId
  if (typeof source.commandName === 'string') result.commandName = source.commandName
  if (toolName === WORKFLOW_DRY_RUN_TOOL && source.ok === true && source.isDryRun === true) {
    const instanceId = workflowInstanceIdSchema.safeParse(source.instanceId)
    if (instanceId.success) result.recordId = instanceId.data
  }
  return result
}

function hasSuccessfulBatchRecord(records: unknown): boolean {
  return Array.isArray(records) && records.some((entry: unknown) => {
    if (!entry || typeof entry !== 'object') return false
    const record = entry as Record<string, unknown>
    return typeof record.recordId === 'string' && record.status === 'updated'
  })
}

async function normalizeReturnedFailure(
  output: Record<string, unknown>,
  toolName: string,
): Promise<NonNullable<AiPendingActionExecutionResult['error']>> {
  const firstIssue: unknown = Array.isArray(output.issues) ? output.issues[0] : null
  if (toolName === WORKFLOW_DRY_RUN_TOOL && firstIssue && typeof firstIssue === 'object') {
    const issue = firstIssue as Record<string, unknown>
    if (issue.code === 'not_found' && issue.message === 'Workflow definition not found') {
      return { code: issue.code, message: issue.message }
    }
  }
  return { code: 'execution_failed', message: await resolvePendingActionExecutionFailedMessage() }
}

/**
 * Extract per-record handler failures from a bulk tool's return value so
 * they can be persisted onto the pending-action row's `failedRecords[]`.
 *
 * Bulk mutation tools (Step 5.14) return a result of the shape:
 *   { commandName, records: [{ recordId, status, before, after, error? }],
 *     failedRecordIds: string[], error? }
 *
 * We pull the entries whose `status !== 'updated'` AND carry an `error`
 * object, coerce them to the `AiPendingActionFailedRecord` shape, and
 * return them so the executor can merge with re-check-sourced failures
 * at the final `executing → confirmed` transition (spec §9.8 line 746:
 * "a failure inside the confirm handler ... is recorded per-record in
 * executionResult.failedRecords[] / row.failedRecords").
 *
 * Returns an empty array when the handler output does not carry the
 * batch shape (single-record tools never populate this — their failures
 * either throw from the handler and land in `executionResult.error` or
 * succeed cleanly).
 */
/**
 * Convert a thrown handler error into the structured shape we persist on
 * `executionResult.error`. The previous implementation only kept
 * `{ code: 'handler_error', message }` — for ZodError that flattened to
 * the literal string "Invalid input", which was not enough context for
 * the operator's "Fix with AI" retry to actually fix anything. This
 * version preserves the original error name, Zod issues / fieldErrors,
 * an `input` echo of the submitted arguments, and any
 * structured `cause` so the model can self-correct.
 *
 * Stack traces are deliberately gated behind `OM_AI_INCLUDE_HANDLER_STACK=1`
 * — they're noise to the model and a leak risk in tenant-visible UI.
 */
function buildHandlerErrorFromThrown(
  error: unknown,
  input: unknown,
): NonNullable<AiPendingActionExecutionResult['error']> {
  const message = error instanceof Error ? error.message : String(error)
  const name = error instanceof Error ? error.name : undefined
  const out: NonNullable<AiPendingActionExecutionResult['error']> = {
    code: 'handler_error',
    message: message || 'Tool handler threw an error.',
  }
  if (name) out.name = name

  if (input !== undefined) {
    try {
      out.input = JSON.parse(JSON.stringify(input))
    } catch {
      // ignore — non-serializable input is rare and the model can still
      // work from the message + Zod issues.
    }
  }

  const details: Record<string, unknown> = {}

  if (error && typeof error === 'object') {
    const err = error as Record<string, unknown>
    // ZodError: forward `issues[]` verbatim and a flat `fieldErrors`
    // form so the model can locate the failing field by name even when
    // the message has been collapsed to "Invalid input".
    const issues = err.issues
    if (Array.isArray(issues) && issues.length > 0) {
      details.issues = issues.map((issue) => {
        if (!issue || typeof issue !== 'object') return issue
        const obj = issue as Record<string, unknown>
        return {
          path: Array.isArray(obj.path) ? obj.path : undefined,
          message: typeof obj.message === 'string' ? obj.message : undefined,
          code: typeof obj.code === 'string' ? obj.code : undefined,
          ...(typeof obj.expected === 'string' ? { expected: obj.expected } : {}),
          ...(typeof obj.received === 'string' ? { received: obj.received } : {}),
        }
      })
      const fieldErrors: Record<string, string[]> = {}
      for (const issue of issues as Array<Record<string, unknown>>) {
        const path = Array.isArray(issue.path) ? issue.path.join('.') : ''
        const msg = typeof issue.message === 'string' ? issue.message : null
        if (!path || !msg) continue
        if (!fieldErrors[path]) fieldErrors[path] = []
        fieldErrors[path].push(msg)
      }
      if (Object.keys(fieldErrors).length > 0) {
        details.fieldErrors = fieldErrors
      }
      if (out.code === 'handler_error') out.code = 'validation_error'
    }
    // Forward a known `code` if the handler error carries one.
    if (typeof err.code === 'string' && err.code.length > 0) {
      out.code = err.code
    }
    // Carry the cause when it is JSON-serializable (string, number, plain object).
    if (err.cause !== undefined) {
      try {
        details.cause = JSON.parse(JSON.stringify(err.cause))
      } catch {
        if (err.cause instanceof Error) {
          details.cause = { message: err.cause.message, name: err.cause.name }
        }
      }
    }
    // Pull through any other plain-object enumerable own props the handler
    // attached (e.g. `expected`, `actual`, `target`).
    for (const key of Object.keys(err)) {
      if (key === 'issues' || key === 'cause' || key === 'code' || key === 'message' || key === 'name' || key === 'stack') continue
      const value = err[key]
      if (value === undefined) continue
      try {
        details[key] = JSON.parse(JSON.stringify(value))
      } catch {
        // skip non-serializable
      }
    }
  }

  if (Object.keys(details).length > 0) {
    out.details = details
  }

  if (process.env.OM_AI_INCLUDE_HANDLER_STACK === '1' && error instanceof Error && error.stack) {
    // Trim to the top frames so the persisted result stays bounded.
    const lines = error.stack.split('\n').slice(0, 6)
    out.stack = lines.join('\n')
  }

  return out
}

function extractHandlerFailedRecords(raw: unknown): AiPendingActionFailedRecord[] {
  if (!raw || typeof raw !== 'object') return []
  const source = raw as Record<string, unknown>
  const records = source.records
  if (!Array.isArray(records) || records.length === 0) return []
  const out: AiPendingActionFailedRecord[] = []
  for (const entry of records) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    if (typeof record.recordId !== 'string') continue
    const status = typeof record.status === 'string' ? record.status : null
    if (status === 'updated') continue
    const errorField = record.error
    if (!errorField || typeof errorField !== 'object') continue
    const error = errorField as Record<string, unknown>
    const code = typeof error.code === 'string' ? error.code : 'handler_error'
    const message = typeof error.message === 'string' ? error.message : 'Record update failed.'
    out.push({
      recordId: record.recordId,
      error: { code, message },
    })
  }
  return out
}

function mergeFailedRecords(
  recheck: AiPendingActionFailedRecord[] | null | undefined,
  handler: AiPendingActionFailedRecord[] | null | undefined,
): AiPendingActionFailedRecord[] | null {
  const seen = new Map<string, AiPendingActionFailedRecord>()
  for (const entry of recheck ?? []) {
    if (entry && typeof entry.recordId === 'string' && !seen.has(entry.recordId)) {
      seen.set(entry.recordId, entry)
    }
  }
  for (const entry of handler ?? []) {
    if (entry && typeof entry.recordId === 'string' && !seen.has(entry.recordId)) {
      seen.set(entry.recordId, entry)
    }
  }
  if (seen.size === 0) return null
  return Array.from(seen.values())
}

function addCorrelationField(
  target: Record<string, string>,
  key: string,
  value: unknown,
): void {
  if (typeof value !== 'string') return
  const trimmed = value.trim()
  if (trimmed.length > 0) target[key] = trimmed
}

function buildPendingActionAmbientCorrelation(action: AiPendingAction): Record<string, string> {
  const correlation: Record<string, string> = {}
  addCorrelationField(correlation, 'correlationId', action.correlationId)
  addCorrelationField(correlation, 'apiKeyId', action.apiKeyId)
  addCorrelationField(correlation, 'pendingActionId', action.id)
  addCorrelationField(correlation, 'requestedByUserId', action.createdByUserId)
  addCorrelationField(correlation, 'channel', action.channel)
  return correlation
}

function toToolHandlerContext(
  ctx: PendingActionExecuteContext,
  tool: AiToolDefinition,
  action: AiPendingAction,
  expectedRecordVersions: Record<string, string>,
): McpToolContext {
  return {
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
    userId: ctx.userId,
    container: ctx.container,
    userFeatures: ctx.userFeatures,
    isSuperAdmin: ctx.isSuperAdmin,
    tool,
    approvedPendingActionId: action.id,
    expectedRecordVersions,
    auditCorrelation: {
      correlationId: action.correlationId ?? null,
      apiKeyId: action.apiKeyId ?? null,
      pendingActionId: action.id,
      requestedByUserId: action.createdByUserId,
    },
  }
}

async function clearNotificationsForResolvedRow(
  ctx: PendingActionExecuteContext,
  row: AiPendingAction,
): Promise<void> {
  if (!isPendingActionNotifiable(row)) return
  await clearPendingActionNotifications(ctx.container, row.id, {
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId ?? null,
  })
}

/**
 * Idempotent entry point for the Step 5.8 confirm route.
 *
 * - If the action is already `confirmed` with a stored `executionResult`,
 *   returns that prior result without re-invoking the handler (double-click /
 *   retry contract).
 * - If the action is already `confirmed` without a stored `executionResult`
 *   (shouldn't happen in practice), returns a synthesized empty result.
 * - If the action is still `pending`, runs the transitions and the handler.
 * - Any other status is rejected at the re-check layer before this helper
 *   is ever called; this helper treats them as invariant violations.
 * - A caller without the tool's `requiredFeatures` is refused before any
 *   state transition, so the row stays `pending` (mirrors the re-check).
 */
export async function executePendingActionConfirm(
  input: PendingActionExecuteInput,
): Promise<PendingActionExecuteResult> {
  return executeRecheckedPendingActionConfirm(input)
}

export async function executeRecheckedPendingActionConfirm(
  input: PendingActionExecuteInput,
  executionPlan?: Extract<PendingActionExecutionPlan, { kind: 'run' }>,
): Promise<PendingActionExecuteResult> {
  const { action, agent, tool, ctx, failedRecords, now } = input
  const agentId = agent?.id ?? action.agentId
  const repo = input.repo ?? new AiPendingActionRepository(ctx.container.resolve('em'))
  const scope = {
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
    userId: ctx.userId,
  }
  const clock = now ?? new Date()
  const emitter: ConfirmedEmitter = input.emitEvent ?? defaultConfirmedEmitter

  if (action.status === 'confirmed') {
    const prior = (action.executionResult ?? {}) as AiPendingActionExecutionResult
    return { ok: true, action, executionResult: prior }
  }

  if (action.status === 'executing') {
    const prior = (action.executionResult ?? {}) as AiPendingActionExecutionResult
    return { ok: true, action, executionResult: prior }
  }

  if (action.status !== 'pending') {
    return {
      ok: false,
      action,
      executionResult: {
        error: { code: 'invalid_status', message: `Action is in status "${action.status}".` },
      },
      cause: new Error(`Action is in status "${action.status}"`),
    }
  }

  const toolFeatures = tool.requiredFeatures ?? []
  if (!hasRequiredFeatures(toolFeatures, ctx.userFeatures, ctx.isSuperAdmin)) {
    return {
      ok: false,
      action,
      executionResult: {
        error: {
          code: 'tool_features_denied',
          message: await resolveToolFeaturesDeniedMessage(toolFeatures),
        },
      },
      cause: new Error(`Caller lacks one of the tool's required features for "${tool.name}"`),
    }
  }

  const partialFailedRecords =
    Array.isArray(failedRecords) && failedRecords.length > 0 ? failedRecords : null

  let plan: PendingActionExecutionPlan | undefined = executionPlan
  if (!plan) {
    const checkedInput = recheckPendingActionToolInput(action, tool)
    if (!checkedInput.ok) {
      return {
        ok: false,
        action,
        executionResult: { error: { code: checkedInput.code, message: checkedInput.message } },
        cause: new Error(checkedInput.message),
      }
    }
    plan = planPendingActionExecution(action, tool, partialFailedRecords, checkedInput.toolInput)
    if (plan.kind === 'run') {
      plan = restorePendingActionHandlerInput(action, tool, plan, checkedInput.toolInput, partialFailedRecords)
        ?? { kind: 'refuse', code: 'stale_version', staleRecordIds: [] }
    }
  }
  if (plan.kind === 'refuse') {
    const messages = await resolvePendingActionBatchMessages()
    return {
      ok: false,
      action,
      executionResult: { error: { code: plan.code, message: messages.batchNotApplicable } },
      cause: new Error(`Pending action "${action.id}" no longer matches its approved preview`),
    }
  }
  if (plan.droppedDuplicateRecordIds.length > 0) {
    logger.warn('Pending action input repeats previewed records; only the first entry per record runs', {
      pendingActionId: action.id,
      toolName: tool.name,
      recordIds: plan.droppedDuplicateRecordIds,
    })
  }
  const batchMessages =
    plan.notPreviewedRecordIds.length > 0 || plan.droppedDuplicateRecordIds.length > 0
      ? await resolvePendingActionBatchMessages()
      : null
  const notPreviewedFailedRecords = batchMessages
    ? toNotPreviewedFailedRecords(plan.notPreviewedRecordIds, batchMessages)
    : null
  const droppedDuplicateFailedRecords = batchMessages
    ? toDuplicateDroppedFailedRecords(plan.droppedDuplicateRecordIds, batchMessages)
    : null
  const blockedFailedRecords = mergeFailedRecords(partialFailedRecords, notPreviewedFailedRecords)
  const preExecutionFailedRecords = mergeFailedRecords(blockedFailedRecords, droppedDuplicateFailedRecords)

  let confirmedRow: AiPendingAction
  try {
    confirmedRow = await repo.setStatus(action.id, 'confirmed', scope, {
      expectedStatus: 'pending',
      resolvedByUserId: ctx.userId,
      now: clock,
      ...(preExecutionFailedRecords ? { failedRecords: preExecutionFailedRecords } : {}),
    })
  } catch (error) {
    if (!(error instanceof AiPendingActionStateError)) throw error
    const current = await repo.getByIdForApprover(
      action.id,
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
      { userId: scope.userId, canApproveAny: (action.channel ?? 'agent') !== 'agent' },
    )
    if (!current) throw error
    if (current.status === 'confirmed' || current.status === 'executing') {
      return { ok: true, action: current, executionResult: current.executionResult ?? {} }
    }
    return {
      ok: false,
      action: current,
      executionResult: current.executionResult ?? {
        error: { code: 'invalid_status', message: await resolvePendingActionAlreadyResolvedMessage() },
      },
      cause: error,
    }
  }
  const leaseScope = { tenantId: scope.tenantId, pendingActionId: confirmedRow.id }
  const runUnderExecutionLease = <T>(work: () => Promise<T>): Promise<T> =>
    typeof repo.withExecutionLease === 'function'
      ? repo.withExecutionLease(leaseScope, work)
      : runWithInProcessPendingActionExecutionLease(leaseScope, work)

  let executionOutcome:
    | {
        kind: 'finalized'
        finalRow: AiPendingAction
        executionResult: AiPendingActionExecutionResult
        executionError: NonNullable<AiPendingActionExecutionResult['error']> | null
        thrownFailure: { error: NonNullable<AiPendingActionExecutionResult['error']>; cause: unknown } | undefined
        mergedFailedRecords: AiPendingActionFailedRecord[] | null
      }
    | {
        kind: 'conflict'
        result: PendingActionExecuteFail
      }

  try {
    executionOutcome = await runUnderExecutionLease(async () => {
      const executingRow = await repo.setStatus(confirmedRow.id, 'executing', scope, {
        expectedStatus: 'confirmed',
        now: clock,
      })

      const ambientCorrelation = buildPendingActionAmbientCorrelation(action)
      const handlerContext = toToolHandlerContext(ctx, tool, action, plan.expectedRecordVersions)
      let handlerOutput: unknown
      let thrownFailure: { error: NonNullable<AiPendingActionExecutionResult['error']>; cause: unknown } | undefined
      try {
        handlerOutput = await withAuditCorrelation(ambientCorrelation, () =>
          tool.handler(plan.input as never, handlerContext),
        )
      } catch (error) {
        thrownFailure = {
          error: buildHandlerErrorFromThrown(error, plan.input),
          cause: error,
        }
      }

      const output = handlerOutput && typeof handlerOutput === 'object' && !Array.isArray(handlerOutput)
        ? handlerOutput as Record<string, unknown>
        : null
      const returnedFailure = output?.ok === false && !(tool.isBulk && hasSuccessfulBatchRecord(output.records))
        ? await normalizeReturnedFailure(output, tool.name)
        : null
      const executionError = thrownFailure?.error ?? returnedFailure
      const executionResult = executionError ? { error: executionError } : normalizeExecutionResult(output, tool.name)
      const handlerFailedRecords = !returnedFailure || tool.isBulk ? extractHandlerFailedRecords(handlerOutput) : []
      const mergedFailedRecords = mergeFailedRecords(
        mergeFailedRecords(blockedFailedRecords, handlerFailedRecords),
        droppedDuplicateFailedRecords,
      )
      const targetStatus = executionError ? 'failed' : 'confirmed'
      try {
        const finalRow = await repo.setStatus(executingRow.id, targetStatus, scope, {
          expectedStatus: 'executing',
          resolvedByUserId: ctx.userId,
          executionResult,
          now: clock,
          ...(thrownFailure ? {} : { failedRecords: mergedFailedRecords }),
        })
        return {
          kind: 'finalized',
          finalRow,
          executionResult,
          executionError,
          thrownFailure,
          mergedFailedRecords,
        }
      } catch (error) {
        if (!(error instanceof AiPendingActionStateError)) throw error
        // Another actor (e.g., an operator reconciliation after lease loss) already
        // transitioned this row out of `executing`. Do not overwrite its recorded
        // outcome and do not emit a conflicting second lifecycle event.
        logger.warn('Pending action finalization skipped: state changed before handler completed', {
          pendingActionId: executingRow.id,
          attemptedStatus: targetStatus,
          currentStatus: error.from,
          correlationId: action.correlationId ?? null,
        })
        reportTelemetryError(error, {
          module: 'ai_assistant',
          code: 'ai_assistant.pending_action_late_completion_conflict',
        })
        const current = await repo.getByIdForApprover(
          executingRow.id,
          { tenantId: scope.tenantId, organizationId: scope.organizationId },
          { userId: scope.userId, canApproveAny: (action.channel ?? 'agent') !== 'agent' },
        )
        const fallbackRow = current ?? executingRow
        return {
          kind: 'conflict',
          result: {
            ok: false,
            action: fallbackRow,
            executionResult: fallbackRow.executionResult ?? executionResult,
            cause: error,
          },
        }
      }
    })
  } catch (error) {
    if (!(error instanceof AiPendingActionExecutionActiveError)) throw error
    const current = await repo.getByIdForApprover(
      confirmedRow.id,
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
      { userId: scope.userId, canApproveAny: (action.channel ?? 'agent') !== 'agent' },
    )
    return {
      ok: false,
      action: current ?? confirmedRow,
      executionResult: {
        error: {
          code: 'execution_still_active',
          message: await resolvePendingActionExecutionStillActiveMessage(),
        },
      },
      cause: error,
    }
  }

  if (executionOutcome.kind === 'conflict') {
    return executionOutcome.result
  }

  const { finalRow, executionResult, executionError, thrownFailure, mergedFailedRecords } = executionOutcome
  const emitFailedRecordsPayload =
    !thrownFailure && Array.isArray(mergedFailedRecords) && mergedFailedRecords.length > 0
      ? mergedFailedRecords
      : null
  await emitConfirmed(emitter, {
    pendingActionId: finalRow.id,
    agentId,
    toolName: tool.name,
    status: finalRow.status,
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId ?? null,
    userId: ctx.userId,
    resolvedByUserId: ctx.userId,
    resolvedAt: (finalRow.resolvedAt ?? clock).toISOString?.() ?? new Date(clock).toISOString(),
    executionResult,
    ...(emitFailedRecordsPayload ? { failedRecords: emitFailedRecordsPayload } : {}),
  })
  await clearNotificationsForResolvedRow(ctx, finalRow)
  if (executionError) {
    return { ok: false, action: finalRow, executionResult, cause: thrownFailure?.cause }
  }
  return { ok: true, action: finalRow, executionResult }
}

export const PENDING_ACTION_CONFIRMED_EVENT_ID = CONFIRMED_EVENT_ID

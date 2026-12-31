import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { isCancelledOrderStatus } from '@open-mercato/shared/lib/sales/orderStatus'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { checkoutSubmitStepInputSchema } from '../data/validators'
import { emitCheckoutEvent } from '../events'
import { notifyCheckoutAttentionRequired } from '../lib/opsNotification'
import { writeSessionEvent } from '../lib/sessionEvents'
import { deliverPendingSessionEvents } from '../lib/sessionPendingEvents'
import {
  writeCheckpoint,
  writeFailedTerminal,
  writeReopenTerminal,
  type AttemptTerminalResult,
  type SubmitProgress,
} from '../lib/submitCheckpoints'
import {
  documentRefFor,
  executeCommand,
  readErrorCode,
  stockReservationKeyFor,
  trustedSubmitContext,
  type SubmitScope,
  type SubmitStep,
} from '../lib/submitSupport'
import { releaseAttemptHolds, type HoldReleaseOutcome } from './submit'

const logger = createLogger('checkout').child({ component: 'submit-compensation' })

export const ORDER_CANCEL_ATTEMPTS = 3

/** The failure being compensated, as the orchestrator (or CH5b's resume) read it. */
export type SubmitFailureInput = {
  code: string
  httpStatus: number
  details?: Record<string, unknown>
  atStep: SubmitStep
  notify?: boolean
  createDispatched?: boolean
  salesOrderId?: string | null
}

export type SubmitCompensateInput = SubmitScope & { sessionId: string; attempt: number; failure: SubmitFailureInput }

export type SubmitCompensateOutcome =
  | 'reopened'
  | 'compensated'
  | 'compensation_failed'
  | 'order_confirmed'
  | 'interrupted'
  | 'stalled'
  | 'resume_at_5c'

export type SubmitCompensateResult = { outcome: SubmitCompensateOutcome; salesOrderId: string | null }

type AttemptRow = {
  status: string
  submit_attempt: number
  submit_progress: SubmitProgress | null
  sales_order_id: string | null
  failure_code: string | null
  link_id: string | null
  cart_id: string
}

const LIVE_STATUSES = new Set(['submitting', 'awaiting_payment'])

async function readAttemptRow(em: EntityManager, input: SubmitCompensateInput): Promise<AttemptRow | null> {
  const rows = await em.execute<AttemptRow[]>(
    `SELECT status, submit_attempt, submit_progress, sales_order_id, failure_code, link_id, cart_id, link_slot_attempt
       FROM checkout_sessions
      WHERE id = ? AND tenant_id = ? AND organization_id = ? AND deleted_at IS NULL`,
    [input.sessionId, input.tenantId, input.organizationId],
  )
  const row = Array.isArray(rows) ? rows[0] : undefined
  if (!row || Number(row.submit_attempt) !== input.attempt || !LIVE_STATUSES.has(row.status)) return null
  return { ...row, submit_attempt: Number(row.submit_attempt) }
}

function scopeOf(input: SubmitScope): SubmitScope {
  return { tenantId: input.tenantId, organizationId: input.organizationId }
}

function terminalResult(failure: SubmitFailureInput): AttemptTerminalResult {
  return { code: failure.code, httpStatus: failure.httpStatus, ...(failure.details ? { details: failure.details } : {}) }
}

function holdIdentity(input: SubmitCompensateInput, cartId: string) {
  return {
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    sessionId: input.sessionId,
    attempt: input.attempt,
    cartId,
    stockReservationKey: stockReservationKeyFor(input.sessionId, input.attempt),
  }
}

function actionNames(outcomes: HoldReleaseOutcome[]): string[] {
  return outcomes.filter((outcome) => outcome.ok).map((outcome) => outcome.action)
}

async function emitSafely(eventId: 'checkout.compensation.executed' | 'checkout.compensation.failed', payload: Record<string, unknown>, sessionId: string) {
  try {
    await emitCheckoutEvent(eventId, payload)
  } catch (error) {
    reportTelemetryError(error, { module: 'checkout', code: 'checkout.compensation_event_failed', attributes: { sessionId, eventId } })
  }
}

/** §7.3: a failed compensation action is a `failure` event, `reportError`, `checkout.compensation.failed` and the ops notification. */
async function recordCompensationFailure(
  container: AwilixContainer,
  input: SubmitCompensateInput,
  failure: { action: string; retryCount: number; error: unknown; salesOrderId: string | null },
): Promise<void> {
  const scope = scopeOf(input)
  reportTelemetryError(failure.error, {
    module: 'checkout',
    code: 'checkout.compensation_failed',
    attributes: { sessionId: input.sessionId, attempt: input.attempt, action: failure.action, retryCount: failure.retryCount },
  })
  try {
    await writeSessionEvent((container.resolve('em') as EntityManager).fork(), {
      ...scope,
      sessionId: input.sessionId,
      kind: 'failure',
      actor: 'system',
      payload: {
        attempt: input.attempt,
        atStep: input.failure.atStep,
        action: failure.action,
        retryCount: failure.retryCount,
        failureCode: input.failure.code,
        salesOrderId: failure.salesOrderId,
      },
    })
  } catch (error) {
    reportTelemetryError(error, { module: 'checkout', code: 'checkout.compensation_failure_event_failed', attributes: { sessionId: input.sessionId } })
  }
  await emitSafely('checkout.compensation.failed', {
    ...scope,
    sessionId: input.sessionId,
    attempt: input.attempt,
    atStep: input.failure.atStep,
    action: failure.action,
    retryCount: failure.retryCount,
  }, input.sessionId)
}

async function notify(container: AwilixContainer, input: SubmitCompensateInput, failureCode: string, salesOrderId: string | null) {
  await notifyCheckoutAttentionRequired(container, {
    ...scopeOf(input),
    sessionId: input.sessionId,
    attempt: input.attempt,
    failureCode,
    salesOrderId,
  })
}

type RetireResult = { retired: true } | { retired: false; documentId: string }

/**
 * §7.3 "5a/5b with no order": a dispatched create may have committed, so the creation key is
 * retired first. `{ retired: false }` means the order exists and compensation must cancel it
 * (the orchestrator resumes at 5c). A quote under the key is a defect; no order of this attempt
 * can exist then, so the reopen goes on.
 */
async function retireCreationKey(
  container: AwilixContainer,
  input: SubmitCompensateInput,
): Promise<{ kind: 'retired' } | { kind: 'exists'; documentId: string } | { kind: 'failed'; error: unknown }> {
  try {
    const result = await executeCommand<Record<string, unknown>, RetireResult>(
      container,
      'sales.documents.retire_creation_key',
      { ...scopeOf(input), creationKey: documentRefFor(input.sessionId, input.attempt), documentKind: 'order' },
      trustedSubmitContext(container, scopeOf(input), 'checkout.submit.compensation'),
    )
    return result.retired ? { kind: 'retired' } : { kind: 'exists', documentId: result.documentId }
  } catch (error) {
    if (readErrorCode(error) === 'document_creation_key_conflict') {
      reportTelemetryError(error, { module: 'checkout', code: 'checkout.document_creation_key_conflict', attributes: { sessionId: input.sessionId, attempt: input.attempt } })
      return { kind: 'retired' }
    }
    return { kind: 'failed', error }
  }
}

/** §7.3 "Refusals before an order exists": the reopen claim, the keyed releases, then status `open`. */
async function reopenAttempt(
  container: AwilixContainer,
  input: SubmitCompensateInput,
  row: AttemptRow,
): Promise<SubmitCompensateResult> {
  const scope = scopeOf(input)
  const em = (container.resolve('em') as EntityManager).fork()
  if (input.failure.createDispatched) {
    const retired = await retireCreationKey(container, input)
    if (retired.kind === 'exists') return { outcome: 'resume_at_5c', salesOrderId: retired.documentId }
    if (retired.kind === 'failed') {
      await recordCompensationFailure(container, input, { action: 'retire_creation_key', retryCount: 1, error: retired.error, salesOrderId: null })
      await notify(container, input, input.failure.code, null)
      return { outcome: 'stalled', salesOrderId: null }
    }
  }
  const claimed = await writeCheckpoint(em, scope, {
    sessionId: input.sessionId,
    attempt: input.attempt,
    eligibleStatuses: ['submitting'],
    expectedPrior: [row.submit_progress],
    set: { submitProgress: 'reopening' },
  })
  const holds = await releaseAttemptHolds(container, holdIdentity(input, row.cart_id), 'submit_failed')
  if (!claimed) return { outcome: 'interrupted', salesOrderId: null }
  for (const failed of holds.filter((outcome) => !outcome.ok)) {
    await recordCompensationFailure(container, input, { action: failed.action, retryCount: 1, error: failed.error, salesOrderId: null })
  }
  const actions = actionNames(holds)
  const reopened = await writeReopenTerminal(em, scope, {
    session: { id: input.sessionId, cartId: row.cart_id, linkId: row.link_id },
    attempt: input.attempt,
    result: terminalResult(input.failure),
    atStep: input.failure.atStep,
    actions,
  })
  if (!reopened) return { outcome: 'interrupted', salesOrderId: null }
  await emitSafely('checkout.compensation.executed', {
    ...scope,
    sessionId: input.sessionId,
    attempt: input.attempt,
    atStep: input.failure.atStep,
    actions,
  }, input.sessionId)
  if (input.failure.notify || holds.some((outcome) => !outcome.ok)) await notify(container, input, input.failure.code, null)
  return { outcome: 'reopened', salesOrderId: null }
}

type StatusEntryLookup = {
  resolveOrderStatusEntryId(params: SubmitScope & { value: 'draft' | 'confirmed' | 'canceled' }): Promise<string | null>
}

type CancelOutcome = { kind: 'canceled' } | { kind: 'confirmed' } | { kind: 'failed'; error: unknown; retryCount: number }

function readConflictStatus(error: unknown): string | null {
  if (!isCrudHttpError(error) || error.status !== 409 || readErrorCode(error) !== 'order_status_conflict') return null
  const current = (error.body as Record<string, unknown> | undefined)?.currentStatus
  return typeof current === 'string' ? current : null
}

/**
 * §7.3 transition fencing: `canceled` only from `draft`, retried in-process. `409` with `canceled`
 * (or the `cancelled` spelling) is the same transition twice (done); `409` with `confirmed` means a
 * confirm won; `409` with any other status lost to another transition and is not retried; `503
 * order_event_not_enqueued` and other errors are retried.
 */
async function cancelOrder(container: AwilixContainer, input: SubmitCompensateInput, salesOrderId: string): Promise<CancelOutcome> {
  const scope = scopeOf(input)
  const lookup = tryResolve<StatusEntryLookup>(container, 'salesDocumentLookupService')
  const [draft, canceled] = lookup
    ? await Promise.all([
        lookup.resolveOrderStatusEntryId({ ...scope, value: 'draft' }),
        lookup.resolveOrderStatusEntryId({ ...scope, value: 'canceled' }),
      ])
    : [null, null]
  if (!draft || !canceled) {
    return { kind: 'failed', retryCount: 0, error: new CrudHttpError(503, { error: '[internal] the order status dictionary has no draft or canceled entry', code: 'checkout_sessions_unavailable' }) }
  }
  let lastError: unknown = null
  for (let attempt = 1; attempt <= ORDER_CANCEL_ATTEMPTS; attempt += 1) {
    try {
      await executeCommand(
        container,
        'sales.orders.update',
        { id: salesOrderId, statusEntryId: canceled, expectedStatusEntryId: draft },
        trustedSubmitContext(container, scope, 'checkout.submit.compensation'),
      )
      return { kind: 'canceled' }
    } catch (error) {
      const current = readConflictStatus(error)
      if (isCancelledOrderStatus(current)) return { kind: 'canceled' }
      if (current === 'confirmed') return { kind: 'confirmed' }
      if (current !== null && current !== 'draft') return { kind: 'failed', error, retryCount: attempt }
      lastError = error
      logger.warn('the order cancel failed; retrying', { sessionId: input.sessionId, attempt: input.attempt, try: attempt, code: readErrorCode(error) })
    }
  }
  return { kind: 'failed', error: lastError, retryCount: ORDER_CANCEL_ATTEMPTS }
}

/** §7.3 "Cancel the order": the `compensating` checkpoint, the fenced cancel, the keyed releases, the terminal write. */
async function cancelAndFail(
  container: AwilixContainer,
  input: SubmitCompensateInput,
  row: AttemptRow,
  salesOrderId: string,
): Promise<SubmitCompensateResult> {
  const scope = scopeOf(input)
  const em = (container.resolve('em') as EntityManager).fork()
  if (row.submit_progress !== 'compensating') {
    const won = await writeCheckpoint(em, scope, {
      sessionId: input.sessionId,
      attempt: input.attempt,
      eligibleStatuses: ['submitting', 'awaiting_payment'],
      expectedPrior: [row.submit_progress],
      set: { submitProgress: 'compensating', failureCode: input.failure.code, salesOrderIdIfNull: salesOrderId },
    })
    if (!won) return { outcome: 'interrupted', salesOrderId }
  }
  const failureCode = row.submit_progress === 'compensating' && row.failure_code ? row.failure_code : input.failure.code

  const cancel = await cancelOrder(container, input, salesOrderId)
  if (cancel.kind === 'confirmed') {
    await writeCheckpoint(em, scope, {
      sessionId: input.sessionId,
      attempt: input.attempt,
      eligibleStatuses: ['submitting'],
      expectedPrior: ['compensating'],
      set: { submitProgress: 'order_confirmed', failureCode: null, failureDetail: null },
    })
    reportTelemetryError(new Error('[internal] a confirm won the order the submit was compensating'), {
      module: 'checkout',
      code: 'checkout.compensation_lost_to_confirm',
      attributes: { sessionId: input.sessionId, attempt: input.attempt },
    })
    await notify(container, input, 'order_confirmed_during_compensation', salesOrderId)
    return { outcome: 'order_confirmed', salesOrderId }
  }

  if (cancel.kind === 'failed') {
    await recordCompensationFailure(container, input, { action: 'cancel_order', retryCount: cancel.retryCount, error: cancel.error, salesOrderId })
    await executeCommand(container, 'checkout.session.fail', {
      ...scope,
      sessionId: input.sessionId,
      attempt: input.attempt,
      cartId: row.cart_id,
      linkId: row.link_id,
      failureCode,
      result: terminalResult(input.failure),
      salesOrderId,
      compensated: false,
    } satisfies SubmitFailCommandInput, trustedSubmitContext(container, scope, 'checkout.submit.compensation'))
    await notify(container, input, failureCode, salesOrderId)
    return { outcome: 'compensation_failed', salesOrderId }
  }

  const holds = await releaseAttemptHolds(container, holdIdentity(input, row.cart_id), 'order_canceled')
  for (const failed of holds.filter((outcome) => !outcome.ok)) {
    await recordCompensationFailure(container, input, { action: failed.action, retryCount: 1, error: failed.error, salesOrderId })
  }
  const failed = await executeCommand<SubmitFailCommandInput, { written: boolean }>(container, 'checkout.session.fail', {
    ...scope,
    sessionId: input.sessionId,
    attempt: input.attempt,
    cartId: row.cart_id,
    linkId: row.link_id,
    failureCode,
    result: terminalResult(input.failure),
    salesOrderId,
    compensated: true,
  }, trustedSubmitContext(container, scope, 'checkout.submit.compensation'))
  if (!failed.written) return { outcome: 'interrupted', salesOrderId }
  const actions = ['cancel_order', ...actionNames(holds)]
  try {
    await writeSessionEvent(em, {
      ...scope,
      sessionId: input.sessionId,
      kind: 'compensation',
      actor: 'system',
      payload: { attempt: input.attempt, atStep: input.failure.atStep, actions, failureCode, salesOrderId, status: 'failed', submitProgress: 'compensated' },
    })
  } catch (error) {
    reportTelemetryError(error, { module: 'checkout', code: 'checkout.compensation_event_write_failed', attributes: { sessionId: input.sessionId } })
  }
  await emitSafely('checkout.compensation.executed', {
    ...scope,
    sessionId: input.sessionId,
    attempt: input.attempt,
    atStep: input.failure.atStep,
    actions,
  }, input.sessionId)
  if (input.failure.notify || holds.some((outcome) => !outcome.ok)) await notify(container, input, failureCode, salesOrderId)
  return { outcome: 'compensated', salesOrderId }
}

function parseCompensateInput(rawInput: unknown): SubmitCompensateInput {
  const input = rawInput as SubmitCompensateInput
  checkoutSubmitStepInputSchema.parse({
    sessionId: input?.sessionId,
    tenantId: input?.tenantId,
    organizationId: input?.organizationId,
    attempt: input?.attempt,
  })
  if (!input.failure || typeof input.failure.code !== 'string') {
    throw new CrudHttpError(400, { error: '[internal] compensation needs the failure it compensates', code: 'invalid_request' })
  }
  return input
}

/**
 * `checkout.session.compensate` (§11, §7.3): the reverse of acquisition for one attempt, admitted
 * only through attempt-pinned checkpoint writes. It re-reads the session first, so CH5b's resume
 * calls it with nothing but the attempt identity and the recorded failure. Without an order the
 * attempt returns to `open`; with one, the order is cancelled and the session ends `failed`.
 */
const compensateCommand: CommandHandler<unknown, SubmitCompensateResult> = {
  id: 'checkout.session.compensate',
  isUndoable: false,
  async execute(rawInput, ctx: CommandRuntimeContext) {
    const input = parseCompensateInput(rawInput)
    const container = ctx.container as AwilixContainer
    const em = (container.resolve('em') as EntityManager).fork()
    const row = await readAttemptRow(em, input)
    if (!row) return { outcome: 'interrupted', salesOrderId: input.failure.salesOrderId ?? null }
    const salesOrderId = row.sales_order_id ?? input.failure.salesOrderId ?? null
    if (!salesOrderId) return reopenAttempt(container, input, row)
    return cancelAndFail(container, input, row, salesOrderId)
  },
}

export type SubmitFailCommandInput = SubmitScope & {
  sessionId: string
  attempt: number
  cartId: string
  linkId: string | null
  failureCode: string
  result: AttemptTerminalResult
  salesOrderId: string | null
  compensated: boolean
}

/**
 * `checkout.session.fail` (§11): the terminal `failed` write of an attempt whose order was
 * cancelled (`compensated`) or whose cancel still fails (`compensating` kept, the slot kept),
 * then the delivery of its `checkout.session.failed`.
 */
const failCommand: CommandHandler<unknown, { written: boolean }> = {
  id: 'checkout.session.fail',
  isUndoable: false,
  async execute(rawInput, ctx: CommandRuntimeContext) {
    const input = rawInput as SubmitFailCommandInput
    checkoutSubmitStepInputSchema.parse({ sessionId: input?.sessionId, tenantId: input?.tenantId, organizationId: input?.organizationId, attempt: input?.attempt })
    const container = ctx.container as AwilixContainer
    const scope = scopeOf(input)
    const em = (container.resolve('em') as EntityManager).fork()
    const written = await writeFailedTerminal(em, scope, {
      session: { id: input.sessionId, cartId: input.cartId, linkId: input.linkId },
      attempt: input.attempt,
      failureCode: input.failureCode,
      result: input.result,
      salesOrderId: input.salesOrderId,
      compensated: input.compensated,
    })
    if (written) await deliverPendingSessionEvents(container, scope, input.sessionId)
    return { written }
  },
}

registerCommand(compensateCommand)
registerCommand(failCommand)

export { compensateCommand, failCommand }

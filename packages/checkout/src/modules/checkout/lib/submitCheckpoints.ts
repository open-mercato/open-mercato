import type { EntityManager } from '@mikro-orm/postgresql'
import type { CheckoutSessionAttemptOutcome, CheckoutSessionPendingEvent, CheckoutSessionStatus } from '../data/entities'
import { releaseCheckoutLinkSlot } from './payLinkCartSeed'
import { writeSessionEvent } from './sessionEvents'

export type SubmitScope = { tenantId: string; organizationId: string }

/** `submit_progress` values of the order path (§4.1); `null` is the checkpoint before step 1. */
export type SubmitProgress =
  | 'locked'
  | 'stock_reserved'
  | 'credit_reserved'
  | 'document_created'
  | 'finalized'
  | 'payment_initiated'
  | 'order_confirmed'
  | 'cart_converted'
  | 'compensating'
  | 'compensated'
  | 'reopening'

export type CheckpointSet = {
  status?: CheckoutSessionStatus
  submitProgress?: SubmitProgress | null
  failureCode?: string | null
  failureDetail?: string | null
  salesOrderId?: string | null
  /** Writes `sales_order_id` only when it is still null (§7.3: a write that finds it set keeps it). */
  salesOrderIdIfNull?: string
}

export type CheckpointWrite = {
  sessionId: string
  attempt: number
  eligibleStatuses: CheckoutSessionStatus[]
  /** The checkpoints the caller read; `null` matches a session with no checkpoint yet. */
  expectedPrior: Array<SubmitProgress | null>
  set: CheckpointSet
}

const SET_COLUMNS: Array<[keyof Omit<CheckpointSet, 'salesOrderIdIfNull'>, string]> = [
  ['status', 'status'],
  ['submitProgress', 'submit_progress'],
  ['failureCode', 'failure_code'],
  ['failureDetail', 'failure_detail'],
  ['salesOrderId', 'sales_order_id'],
]

/**
 * §7.3 "Checkpoint writes": one conditional update pinned to the session, the attempt, an
 * eligible status and the expected prior checkpoint. `false` means the write lost: nothing was
 * written, and the caller re-reads instead of overwriting the newer state. Only non-encrypted
 * columns are written here (R10). Run it on the transaction's `em` when it belongs to one.
 */
export async function writeCheckpoint(em: EntityManager, scope: SubmitScope, write: CheckpointWrite): Promise<boolean> {
  if (write.eligibleStatuses.length === 0 || write.expectedPrior.length === 0) return false
  const assignments: string[] = []
  const params: unknown[] = []
  for (const [key, column] of SET_COLUMNS) {
    if (write.set[key] === undefined) continue
    assignments.push(`${column} = ?`)
    params.push(write.set[key])
  }
  if (write.set.salesOrderIdIfNull !== undefined) {
    assignments.push('sales_order_id = coalesce(sales_order_id, ?)')
    params.push(write.set.salesOrderIdIfNull)
  }
  if (write.set.status === 'completed') assignments.push('completed_at = coalesce(completed_at, clock_timestamp())')
  assignments.push('updated_at = clock_timestamp()')

  const priorValues = write.expectedPrior.filter((value): value is SubmitProgress => value !== null)
  const priorClauses: string[] = []
  if (priorValues.length > 0) priorClauses.push(`submit_progress IN (${priorValues.map(() => '?').join(', ')})`)
  if (write.expectedPrior.includes(null)) priorClauses.push('submit_progress IS NULL')

  const rows = await em.execute<Array<{ id: string }>>(
    `UPDATE checkout_sessions
        SET ${assignments.join(', ')}
      WHERE id = ?
        AND tenant_id = ?
        AND organization_id = ?
        AND submit_attempt = ?
        AND status IN (${write.eligibleStatuses.map(() => '?').join(', ')})
        AND (${priorClauses.join(' OR ')})
      RETURNING id`,
    [
      ...params,
      write.sessionId,
      scope.tenantId,
      scope.organizationId,
      write.attempt,
      ...write.eligibleStatuses,
      ...priorValues,
    ],
  )
  return Array.isArray(rows) && rows.length > 0
}

export type PendingSessionEventEntry = CheckoutSessionPendingEvent

/**
 * §10 "Terminal events": appends to `pending_events`, never assigns, so an entry an earlier
 * terminal write still owes stays at the head and is delivered first.
 */
export async function appendPendingSessionEvents(
  em: EntityManager,
  scope: SubmitScope,
  sessionId: string,
  entries: PendingSessionEventEntry[],
): Promise<void> {
  if (entries.length === 0) return
  await em.execute(
    `UPDATE checkout_sessions
        SET pending_events = coalesce(pending_events, '[]'::jsonb) || ?::jsonb
      WHERE id = ? AND tenant_id = ? AND organization_id = ?`,
    [JSON.stringify(entries), sessionId, scope.tenantId, scope.organizationId],
  )
}

/** The definitive answer of an attempt as the attempt row keeps it (§4.5): no PII, no secrets. */
export type AttemptTerminalResult = {
  code: string
  httpStatus: number
  details?: Record<string, unknown>
}

export async function writeAttemptOutcome(
  em: EntityManager,
  scope: SubmitScope,
  input: {
    sessionId: string
    attempt: number
    outcome: CheckoutSessionAttemptOutcome
    terminalResult: AttemptTerminalResult | Record<string, unknown> | null
    salesOrderId?: string | null
  },
): Promise<void> {
  await em.execute(
    `UPDATE checkout_session_attempts
        SET outcome = ?,
            terminal_result = ?::jsonb,
            sales_order_id = coalesce(?, sales_order_id),
            updated_at = clock_timestamp()
      WHERE tenant_id = ? AND organization_id = ? AND session_id = ? AND attempt = ?`,
    [
      input.outcome,
      input.terminalResult === null ? null : JSON.stringify(input.terminalResult),
      input.salesOrderId ?? null,
      scope.tenantId,
      scope.organizationId,
      input.sessionId,
      input.attempt,
    ],
  )
}

export type SubmitSessionRef = { id: string; cartId: string; linkId?: string | null }

/**
 * §7.3 "Refusals before an order exists" / §12.1 reopen: status `open`, conditional on the
 * `reopening` claim of this attempt, with the pay-link slot release, the attempt row `failed`
 * with its definitive refusal and a `compensation` event, in one transaction. `false` means the
 * reopen was not this caller's to finish.
 */
export async function writeReopenTerminal(
  em: EntityManager,
  scope: SubmitScope,
  input: {
    session: SubmitSessionRef
    attempt: number
    result: AttemptTerminalResult
    atStep: string
    actions: string[]
  },
): Promise<boolean> {
  return em.transactional(async (tx) => {
    const won = await writeCheckpoint(tx, scope, {
      sessionId: input.session.id,
      attempt: input.attempt,
      eligibleStatuses: ['submitting'],
      expectedPrior: ['reopening'],
      set: { status: 'open', submitProgress: null, failureCode: null, failureDetail: null },
    })
    if (!won) return false
    if (input.session.linkId) {
      await releaseCheckoutLinkSlot(tx, {
        scope,
        sessionId: input.session.id,
        linkId: input.session.linkId,
        attempt: input.attempt,
        completed: false,
      })
    }
    await writeAttemptOutcome(tx, scope, {
      sessionId: input.session.id,
      attempt: input.attempt,
      outcome: 'failed',
      terminalResult: input.result,
    })
    await writeSessionEvent(tx, {
      ...scope,
      sessionId: input.session.id,
      kind: 'compensation',
      actor: 'system',
      payload: { attempt: input.attempt, atStep: input.atStep, actions: input.actions, failureCode: input.result.code, status: 'open' },
    })
    return true
  })
}

export function sessionFailedEvent(
  scope: SubmitScope,
  session: SubmitSessionRef,
  attempt: number,
  failureCode: string,
): PendingSessionEventEntry {
  return {
    eventId: 'checkout.session.failed',
    payload: {
      sessionId: session.id,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      cartId: session.cartId,
      attempt,
      failureCode,
    },
  }
}

/**
 * §7.3 order-cancel row, the terminal write. `compensated: true` ends the compensation
 * (`compensating → compensated`, the slot released); `false` keeps `compensating` and the slot
 * for `repair-order-compensation`. Both fail the session with `pending_events`
 * [checkout.session.failed] and record the attempt row `failed`, in one transaction.
 */
export async function writeFailedTerminal(
  em: EntityManager,
  scope: SubmitScope,
  input: {
    session: SubmitSessionRef
    attempt: number
    failureCode: string
    result: AttemptTerminalResult
    salesOrderId: string | null
    compensated: boolean
    eligibleStatuses?: CheckoutSessionStatus[]
  },
): Promise<boolean> {
  return em.transactional(async (tx) => {
    const won = await writeCheckpoint(tx, scope, {
      sessionId: input.session.id,
      attempt: input.attempt,
      eligibleStatuses: input.eligibleStatuses ?? (input.compensated ? ['submitting', 'awaiting_payment', 'failed'] : ['submitting', 'awaiting_payment']),
      expectedPrior: ['compensating'],
      set: {
        status: 'failed',
        submitProgress: input.compensated ? 'compensated' : 'compensating',
        failureCode: input.failureCode,
      },
    })
    if (!won) return false
    if (input.compensated && input.session.linkId) {
      await releaseCheckoutLinkSlot(tx, {
        scope,
        sessionId: input.session.id,
        linkId: input.session.linkId,
        attempt: input.attempt,
        completed: false,
      })
    }
    await writeAttemptOutcome(tx, scope, {
      sessionId: input.session.id,
      attempt: input.attempt,
      outcome: 'failed',
      terminalResult: input.result,
      salesOrderId: input.salesOrderId,
    })
    await appendPendingSessionEvents(tx, scope, input.session.id, [
      sessionFailedEvent(scope, input.session, input.attempt, input.failureCode),
    ])
    return true
  })
}

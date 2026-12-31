import { AsyncLocalStorage } from 'node:async_hooks'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import {
  beginTransactionLifetime,
  completeTransactionLifetime,
  type TransactionOutcome,
} from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { buildTrustedCommandContext } from '@open-mercato/shared/lib/commands/trusted-context'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'

export type SubmitScope = { tenantId: string; organizationId: string }

/** The §7.2 step a failure happened at, as `CheckoutSessionEvent` and `checkout.compensation.*` name it. */
export type SubmitStep = '0' | '1' | '2' | '3' | '5a' | '5b' | '5c' | '5d' | '5e' | '6a' | '6c'

export type SubmitFailureMeta = {
  atStep: SubmitStep
  /** `false` when nothing is left to compensate: step 0 rolled back, or a newer writer owns the session. */
  compensate: boolean
  /** A `sales.orders.create` was dispatched, so its creation key is retired before any release (§7.3). */
  createDispatched?: boolean
  /** Raise the §10.1 ops notification with the compensation. */
  notify?: boolean
  /** The attempt's order, when one exists: compensation cancels it (§7.3). */
  salesOrderId?: string
  /** The session `failure_code` when the HTTP body carries no code. */
  failureCode?: string
  /** The attempt step 0 started, so the orchestrator can compensate a failure of `checkout.session.lock`. */
  attempt?: number
}

const SUBMIT_FAILURE = Symbol.for('open-mercato.checkout.submit-failure')

type MarkedError = CrudHttpError & { [SUBMIT_FAILURE]?: SubmitFailureMeta }

export function submitError(
  status: number,
  code: string | null,
  message: string,
  meta: SubmitFailureMeta,
  details?: Record<string, unknown>,
): CrudHttpError {
  const error = new CrudHttpError(status, {
    error: `[internal] ${message}`,
    ...(code ? { code } : {}),
    ...(details ? { details } : {}),
  }) as MarkedError
  Object.defineProperty(error, SUBMIT_FAILURE, { value: meta, enumerable: false })
  return error
}

/** Marks an error a peer raised (a cart refusal, an unexpected throw) with the step it ended. */
export function markSubmitFailure<T>(error: T, meta: SubmitFailureMeta): T {
  if (error && typeof error === 'object' && !(SUBMIT_FAILURE in error)) {
    Object.defineProperty(error, SUBMIT_FAILURE, { value: meta, enumerable: false })
  }
  return error
}

/** Records the attempt on an error's failure meta (marking it first when it has none). */
export function withFailureAttempt<T>(error: T, attempt: number, fallback: SubmitFailureMeta): T {
  markSubmitFailure(error, fallback)
  const meta = readSubmitFailure(error)
  if (meta && meta.attempt === undefined) meta.attempt = attempt
  return error
}

export function readSubmitFailure(error: unknown): SubmitFailureMeta | null {
  if (!error || typeof error !== 'object') return null
  return (error as MarkedError)[SUBMIT_FAILURE] ?? null
}

export function readErrorCode(error: unknown): string | null {
  if (!isCrudHttpError(error)) return null
  const code = (error.body as Record<string, unknown> | undefined)?.code
  return typeof code === 'string' ? code : null
}

export function readErrorDetails(error: unknown): Record<string, unknown> | undefined {
  if (!isCrudHttpError(error)) return undefined
  const details = (error.body as Record<string, unknown> | undefined)?.details
  return details && typeof details === 'object' && !Array.isArray(details) ? (details as Record<string, unknown>) : undefined
}

/** §7.2: the attempt's identities, fixed by step 0. */
export function documentRefFor(sessionId: string, attempt: number): string {
  return `checkout:${sessionId}:${attempt}`
}

export function stockReservationKeyFor(sessionId: string, attempt: number): string {
  return `${documentRefFor(sessionId, attempt)}:stock`
}

export function creditReservationKeyFor(sessionId: string, attempt: number): string {
  return `${documentRefFor(sessionId, attempt)}:credit`
}

type CommandContainer = CommandRuntimeContext['container']

/** A system actor scoped to the session's tenant and organization; peers' audit rows carry its reason. */
export function trustedSubmitContext(container: CommandContainer, scope: SubmitScope, reason: string): CommandRuntimeContext {
  const { ctx } = buildTrustedCommandContext({ ...scope, actorType: 'system', reason })
  return { ...ctx, container }
}

/**
 * `promotions.usage.register` and `promotions.code.use` read their scope from `ctx.auth`, which a
 * trusted system context leaves null; this context adds a scope-only `auth` for those two.
 */
export function trustedPromotionsContext(base: CommandRuntimeContext, scope: SubmitScope): CommandRuntimeContext {
  return { ...base, auth: { tenantId: scope.tenantId, orgId: scope.organizationId } as CommandRuntimeContext['auth'] }
}

export function resolveCommandBus(container: CommandContainer): CommandBus {
  return container.resolve('commandBus') as CommandBus
}

export async function executeCommand<TInput, TResult>(
  container: CommandContainer,
  commandId: string,
  input: TInput,
  ctx: CommandRuntimeContext,
): Promise<TResult> {
  const { result } = await resolveCommandBus(container).execute<TInput, TResult>(commandId, { input, ctx })
  return result
}

/**
 * #8414: a checkout transaction that nested commands join. They receive it as `ctx.transactionalEm`
 * and find its active lifetime with `getTransactionLifetime`, so they run on the same connection
 * and defer their after-commit effects until this transaction completes.
 */
export async function withSubmitTransaction<TResult>(
  em: EntityManager,
  operation: (trx: EntityManager) => Promise<TResult>,
): Promise<TResult> {
  const completion: { settle?: (outcome: TransactionOutcome) => Promise<void> } = {}
  let result: TResult
  try {
    result = await em.fork().transactional(async (trx) => {
      const lifetime = beginTransactionLifetime(trx)
      completion.settle = AsyncLocalStorage.bind((outcome: TransactionOutcome) => {
        trx.resetTransactionContext()
        return completeTransactionLifetime(trx, lifetime, outcome)
      })
      return operation(trx)
    })
  } catch (error) {
    await completion.settle?.('rolled_back')
    throw error
  }
  await completion.settle?.('committed')
  return result
}

/**
 * The caller-transaction contract of `availability` and `promotions` (availability spec §4.1b):
 * `ctx.transactionalEm` only. A `ctx.transactionLifetime` would put the command bus in its
 * ambient mode, which needs handlers that call `ctx.beforeTransactionalWrite`; these do not.
 */
export function joinTransaction(base: CommandRuntimeContext, trx: EntityManager): CommandRuntimeContext {
  return { ...base, transactionalEm: trx }
}

export function submitInterruptedError(atStep: SubmitStep): CrudHttpError {
  return submitError(409, 'submit_interrupted', 'recovery reopened this attempt; resubmit', { atStep, compensate: false })
}

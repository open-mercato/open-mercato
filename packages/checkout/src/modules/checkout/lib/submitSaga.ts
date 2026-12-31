import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { CheckoutSessionSubmitInput } from '../data/validators'
import type {
  SubmitDocumentResult,
  SubmitFinalizeInput,
  SubmitFinalizeResult,
  SubmitLockResult,
  SubmitStepInput,
  SubmitStockResult,
} from '../commands/submit'
import type { SubmitCompensateInput, SubmitCompensateResult, SubmitFailureInput } from '../commands/submitCompensation'
import {
  readErrorCode,
  readErrorDetails,
  readSubmitFailure,
  resolveCommandBus,
  submitInterruptedError,
  type SubmitFailureMeta,
} from './submitSupport'

const RESERVE_FALLBACK: SubmitFailureMeta = { atStep: '3', compensate: true }
const DOCUMENT_FALLBACK: SubmitFailureMeta = { atStep: '5a', compensate: true, createDispatched: true }

export type CheckoutSubmitResult = { status: 'finalized'; sessionId: string; attempt: number; salesOrderId: string }

const MAX_DOCUMENT_RESUMES = 1

async function run<TInput, TResult>(ctx: CommandRuntimeContext, commandId: string, input: TInput): Promise<TResult> {
  const { result } = await resolveCommandBus(ctx.container).execute<TInput, TResult>(commandId, { input, ctx })
  return result
}

/**
 * The failure to compensate. A step marks its own failures; an unmarked throw (a peer bug, a
 * missing handler) after step 0 is compensated with the stage's fallback, never left holding.
 */
function failureOf(error: unknown, fallback: SubmitFailureMeta | null): SubmitFailureInput | null {
  const meta = readSubmitFailure(error) ?? fallback
  if (!meta || !meta.compensate) return null
  return {
    code: readErrorCode(error) ?? meta.failureCode ?? 'submit_failed',
    httpStatus: isCrudHttpError(error) ? error.status : 500,
    ...(readErrorDetails(error) ? { details: readErrorDetails(error) } : {}),
    atStep: meta.atStep,
    notify: meta.notify ?? false,
    createDispatched: meta.createDispatched ?? false,
    salesOrderId: meta.salesOrderId ?? null,
  }
}

/** The answer after a compensation: the step's own CrudHttpError, or a bare `500` for an unexpected throw. */
function responseError(error: unknown, failure: SubmitFailureInput): unknown {
  if (isCrudHttpError(error)) return error
  reportTelemetryError(error, { module: 'checkout', code: 'checkout.submit_failed', attributes: { atStep: failure.atStep } })
  return new CrudHttpError(500, { error: '[internal] the submit failed', code: failure.code })
}

/**
 * The B.4 submit saga I (§7.2 steps 0–6, §7.3, D-CH4-2): `checkout.session.lock` → `reserveStock`
 * → `createDocument` → `finalize`, each a §11 command run through the command bus. A failure a
 * step marks for compensation runs `checkout.session.compensate`; a failure before step 0
 * committed, or a write lost to recovery, is answered as is. Only `lock` sees the request. An
 * order found under the creation key after the one resume is cancelled like any other order.
 */
export async function submitCheckoutSession(ctx: CommandRuntimeContext, input: CheckoutSessionSubmitInput): Promise<CheckoutSubmitResult> {
  let lock: SubmitLockResult
  try {
    lock = await run<CheckoutSessionSubmitInput, SubmitLockResult>(ctx, 'checkout.session.lock', input)
  } catch (error) {
    const attempt = readSubmitFailure(error)?.attempt
    if (!attempt) throw error
    throw await compensate(ctx, input, attempt, error, null)
  }

  const step: SubmitStepInput = { lock }
  const stripped = { sessionId: input.sessionId, tenantId: input.tenantId, organizationId: input.organizationId }
  let stock: SubmitStockResult
  try {
    stock = await run<SubmitStepInput, SubmitStockResult>(ctx, 'checkout.session.reserveStock', step)
  } catch (error) {
    throw await compensate(ctx, stripped, lock.attempt, error, RESERVE_FALLBACK)
  }

  let resumes = 0
  for (;;) {
    try {
      const document = await run<SubmitStepInput, SubmitDocumentResult>(ctx, 'checkout.session.createDocument', step)
      await run<SubmitFinalizeInput, SubmitFinalizeResult>(ctx, 'checkout.session.finalize', { ...step, stock, document })
      return { status: 'finalized', sessionId: lock.sessionId, attempt: lock.attempt, salesOrderId: document.salesOrderId }
    } catch (error) {
      const outcome = await compensate(ctx, stripped, lock.attempt, error, DOCUMENT_FALLBACK, resumes < MAX_DOCUMENT_RESUMES)
      if (outcome !== RESUME_AT_5C) throw outcome
      resumes += 1
    }
  }
}

const RESUME_AT_5C = Symbol('resume_at_5c')

async function compensate(
  ctx: CommandRuntimeContext,
  identity: Pick<CheckoutSessionSubmitInput, 'sessionId' | 'tenantId' | 'organizationId'>,
  attempt: number,
  error: unknown,
  fallback: SubmitFailureMeta | null,
  allowResume = false,
): Promise<unknown> {
  const failure = failureOf(error, fallback)
  if (!failure) return error
  const compensateWith = (recorded: SubmitFailureInput) =>
    run<SubmitCompensateInput, SubmitCompensateResult>(ctx, 'checkout.session.compensate', {
      sessionId: identity.sessionId,
      tenantId: identity.tenantId,
      organizationId: identity.organizationId,
      attempt,
      failure: recorded,
    })
  let result = await compensateWith(failure)
  if (result.outcome === 'resume_at_5c') {
    if (allowResume) return RESUME_AT_5C
    result = await compensateWith({ ...failure, salesOrderId: result.salesOrderId })
  }
  if (result.outcome === 'interrupted') return submitInterruptedError(failure.atStep)
  return responseError(error, failure)
}

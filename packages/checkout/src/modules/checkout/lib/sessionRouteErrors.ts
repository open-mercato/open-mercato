import { NextResponse } from 'next/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { handleCheckoutRouteError } from '../api/helpers'

/** The §9.2 codes the B.1 session routes can answer, with their translated messages. */
const SESSION_ERROR_MESSAGE_KEYS = {
  not_found: 'checkout.sessions.errors.not_found',
  invalid_request: 'checkout.sessions.errors.invalid_request',
  checkout_sessions_unavailable: 'checkout.sessions.errors.checkout_sessions_unavailable',
  cart_store_mismatch: 'checkout.sessions.errors.cart_store_mismatch',
  session_not_open: 'checkout.sessions.errors.session_not_open',
  steps_incomplete: 'checkout.sessions.errors.steps_incomplete',
  sales_channel_unresolved: 'checkout.sessions.errors.sales_channel_unresolved',
  cart_not_active: 'checkout.sessions.errors.cart_not_active',
  cart_locked: 'checkout.sessions.errors.cart_locked',
  submit_in_progress: 'checkout.sessions.errors.submit_in_progress',
  cart_already_ordered: 'checkout.sessions.errors.cart_already_ordered',
  delivery_unavailable: 'checkout.sessions.errors.delivery_unavailable',
  payment_method_unavailable: 'checkout.sessions.errors.payment_method_unavailable',
  link_usage_limit_reached: 'checkout.sessions.errors.link_usage_limit_reached',
  link_password_required: 'checkout.sessions.errors.link_password_required',
  link_unavailable: 'checkout.sessions.errors.link_unavailable',
} as const

export type CheckoutSessionErrorCode = keyof typeof SESSION_ERROR_MESSAGE_KEYS

function isSessionErrorCode(code: string): code is CheckoutSessionErrorCode {
  return Object.prototype.hasOwnProperty.call(SESSION_ERROR_MESSAGE_KEYS, code) && code !== 'not_found' && code !== 'invalid_request'
}

type ZodLikeIssue = { path: PropertyKey[]; code: string; message: string }

function isZodLikeError(error: unknown): error is { issues: ZodLikeIssue[] } {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { name?: unknown; issues?: unknown }
  return candidate.name === 'ZodError' && Array.isArray(candidate.issues)
}

async function sessionErrorBody(
  code: CheckoutSessionErrorCode,
  details?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { translate } = await resolveTranslations()
  const key = SESSION_ERROR_MESSAGE_KEYS[code]
  return { error: code, message: translate(key, key), ...(details ? { details } : {}) }
}

export async function checkoutSessionNotFoundResponse(): Promise<NextResponse> {
  return NextResponse.json(await sessionErrorBody('not_found'), { status: 404 })
}

function readDetails(body: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!body) return undefined
  if (body.details && typeof body.details === 'object' && !Array.isArray(body.details)) {
    return body.details as Record<string, unknown>
  }
  if (Array.isArray(body.steps)) return { steps: body.steps }
  return undefined
}

/**
 * Maps a session-route failure to the §9.2 body `{ error: <code>, message, details? }`. Every
 * `404` is one constant body; a schema failure is `400 invalid_request`. The optimistic-lock
 * `409`, interceptor refusals and everything else keep their platform bodies.
 */
export async function toCheckoutSessionErrorResponse(error: unknown): Promise<NextResponse> {
  if (isCrudHttpError(error)) {
    if (error.status === 404) return checkoutSessionNotFoundResponse()
    const body = error.body as Record<string, unknown> | undefined
    const code = typeof body?.code === 'string' ? body.code : null
    if (code && isSessionErrorCode(code)) {
      return NextResponse.json(
        await sessionErrorBody(code, readDetails(body)),
        { status: error.status, ...(error.headers ? { headers: error.headers } : {}) },
      )
    }
    return handleCheckoutRouteError(error)
  }
  if (isZodLikeError(error)) {
    const { translate } = await resolveTranslations()
    const issues = error.issues.map(({ path, code, message }) => ({
      path: path.map((part) => String(part)),
      code,
      message: translate(message, message),
    }))
    return NextResponse.json(await sessionErrorBody('invalid_request', { issues }), { status: 400 })
  }
  return handleCheckoutRouteError(error)
}

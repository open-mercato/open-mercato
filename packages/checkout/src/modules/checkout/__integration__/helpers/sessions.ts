import { createHash } from 'node:crypto'
import { expect } from '@playwright/test'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  cartStorefrontRequest,
  type CartStorefrontResponse,
} from '@open-mercato/cart/modules/cart/__integration__/helpers'

export const SESSIONS_PATH = '/api/checkout/sessions'
export const SESSION_CURRENT_PATH = '/api/checkout/sessions/current'
export const SESSION_STEP_PATH = '/api/checkout/sessions/current/step'
export const SESSION_CANCEL_PATH = '/api/checkout/sessions/current/cancel'

/** Keys and values no buyer or staff session response may carry (§9.3). */
export const FORBIDDEN_SESSION_KEYS = [
  'tokenHash',
  'token_hash',
  'creditReservationKey',
  'stockReservationKey',
  'submitIdempotencyKey',
  'paymentIntentRef',
  'failureDetail',
  'pendingEvents',
  'linkSlotAttempt',
  'tenantId',
  'organizationId',
  'deletedAt',
]

export type SessionView = Record<string, unknown> & {
  id: string
  status: string
  step: string
  updatedAt: string
}

export type CreatedSession = { token: string; session: SessionView }

type SessionRequestOptions = {
  method?: 'GET' | 'POST' | 'PATCH'
  sessionToken?: string | null
  cartToken?: string | null
  body?: unknown
  headers?: Record<string, string>
}

/** A buyer request addressed by the storefront `Host`, carrying only the tokens it is given. */
export async function sessionRequest(
  hostname: string,
  path: string,
  options: SessionRequestOptions = {},
): Promise<CartStorefrontResponse> {
  return cartStorefrontRequest(hostname, path, {
    method: options.method ?? 'POST',
    cartToken: options.cartToken ?? null,
    body: options.body,
    headers: {
      ...(options.sessionToken ? { 'X-Checkout-Session-Token': options.sessionToken } : {}),
      ...(options.headers ?? {}),
    },
  })
}

export async function createCheckoutSession(
  hostname: string,
  cartToken: string,
  headers: Record<string, string> = {},
): Promise<CreatedSession> {
  const response = await sessionRequest(hostname, SESSIONS_PATH, { cartToken, body: { source: 'cart' }, headers })
  expect(response.status, `session create should be 201 (${response.text})`).toBe(201)
  const body = response.body as CreatedSession
  expect(typeof body.token).toBe('string')
  return body
}

export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

export async function readSessionRow(sessionId: string): Promise<Record<string, unknown> | undefined> {
  return withClient(async (client) => {
    const result = await client.query<Record<string, unknown>>('select * from checkout_sessions where id = $1', [sessionId])
    return (result as unknown as { rows: Array<Record<string, unknown>> }).rows[0]
  })
}

export async function readSessionEventKinds(sessionId: string): Promise<string[]> {
  return withClient(async (client) => {
    const result = await client.query<{ kind: string }>(
      'select kind from checkout_session_events where session_id = $1 order by created_at, id',
      [sessionId],
    )
    return (result as unknown as { rows: Array<{ kind: string }> }).rows.map((row) => row.kind)
  })
}

export async function deleteSessionsForCarts(cartIds: string[]): Promise<void> {
  if (cartIds.length === 0) return
  await withClient(async (client) => {
    await client.query(
      'delete from checkout_session_events where session_id in (select id from checkout_sessions where cart_id = any($1::uuid[]))',
      [cartIds],
    ).catch(() => undefined)
    await client.query('delete from checkout_sessions where cart_id = any($1::uuid[])', [cartIds]).catch(() => undefined)
  })
}

export function expectNoForbiddenKeys(payload: unknown, secrets: string[] = []): void {
  const text = JSON.stringify(payload)
  for (const key of FORBIDDEN_SESSION_KEYS) expect(text, `the response must not carry ${key}`).not.toContain(`"${key}"`)
  for (const secret of secrets) expect(text, 'the response must not echo a secret').not.toContain(secret)
}

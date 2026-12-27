/** @jest-environment node */
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback?: string) => `t(${key})` || fallback,
  })),
}))

import { z } from 'zod'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { toCheckoutSessionErrorResponse } from '../sessionRouteErrors'

async function read(error: unknown) {
  const response = await toCheckoutSessionErrorResponse(error)
  return { status: response.status, body: await response.json() }
}

describe('toCheckoutSessionErrorResponse (§9.2)', () => {
  it('collapses every 404 into one constant body', async () => {
    const bodies = await Promise.all([
      read(new CrudHttpError(404, { error: '[internal] checkout session not found', code: 'not_found' })),
      read(new CrudHttpError(404, { error: '[internal] cart not found' })),
      read(new CrudHttpError(404, { error: '[internal] checkout session source not found' })),
    ])
    for (const entry of bodies) {
      expect(entry).toEqual({
        status: 404,
        body: { error: 'not_found', message: 't(checkout.sessions.errors.not_found)' },
      })
    }
  })

  it('maps a §9.2 code to its translated body with the same status', async () => {
    expect(await read(new CrudHttpError(409, { error: '[internal] not open', code: 'session_not_open' }))).toEqual({
      status: 409,
      body: { error: 'session_not_open', message: 't(checkout.sessions.errors.session_not_open)' },
    })
    expect(await read(new CrudHttpError(503, { error: '[internal] x', code: 'checkout_sessions_unavailable' }))).toEqual({
      status: 503,
      body: { error: 'checkout_sessions_unavailable', message: 't(checkout.sessions.errors.checkout_sessions_unavailable)' },
    })
    expect(await read(new CrudHttpError(422, { error: '[internal] no rate', code: 'delivery_unavailable' }))).toEqual({
      status: 422,
      body: { error: 'delivery_unavailable', message: 't(checkout.sessions.errors.delivery_unavailable)' },
    })
    expect(await read(new CrudHttpError(422, { error: '[internal] not offered', code: 'payment_method_unavailable' }))).toEqual({
      status: 422,
      body: { error: 'payment_method_unavailable', message: 't(checkout.sessions.errors.payment_method_unavailable)' },
    })
  })

  it('carries details.steps for steps_incomplete', async () => {
    const error = new CrudHttpError(422, {
      error: '[internal] steps incomplete',
      code: 'steps_incomplete',
      details: { steps: ['contact', 'addresses'] },
    })
    expect(await read(error)).toEqual({
      status: 422,
      body: {
        error: 'steps_incomplete',
        message: 't(checkout.sessions.errors.steps_incomplete)',
        details: { steps: ['contact', 'addresses'] },
      },
    })
  })

  it('keeps the optimistic-lock 409 and other platform bodies unchanged', async () => {
    const conflictBody = { error: 'Record was modified', code: 'optimistic_lock_conflict', currentUpdatedAt: 'x' }
    expect(await read(new CrudHttpError(409, conflictBody))).toEqual({ status: 409, body: conflictBody })
  })

  it('answers a schema failure with 400 invalid_request and the translated issues', async () => {
    const parsed = z.object({ to: z.enum(['contact']) }).strict().safeParse({ to: 'nowhere' })
    expect(parsed.success).toBe(false)
    const { status, body } = await read(parsed.error)
    expect(status).toBe(400)
    expect(body.error).toBe('invalid_request')
    expect(body.message).toBe('t(checkout.sessions.errors.invalid_request)')
    expect(body.details.issues).toEqual([expect.objectContaining({ path: ['to'] })])
  })

  it('falls back to the generic handler for anything else', async () => {
    expect(await read(new Error('boom'))).toEqual({ status: 500, body: { error: 'Internal server error' } })
  })
})

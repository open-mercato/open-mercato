import { expect, test } from '@playwright/test'

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000'
const OVER_LIMIT_BYTES = 1024 * 1024 + 256

function buildOversizedJson(extraField: Record<string, unknown>): string {
  return JSON.stringify({
    ...extraField,
    padding: 'a'.repeat(OVER_LIMIT_BYTES),
  })
}

test.describe('TC-AUTH-13173: Public auth & customer account request body limits', () => {
  test('POST /api/auth/locale rejects >1 MiB bodies with 413 and accepts in-limit requests', async ({ request }) => {
    const rejected = await request.fetch(`${BASE_URL}/api/auth/locale`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      data: buildOversizedJson({ locale: 'en' }),
    })

    expect(rejected.status()).toBe(413)
    expect(await rejected.json()).toEqual({ error: 'payload_too_large' })

    const accepted = await request.fetch(`${BASE_URL}/api/auth/locale`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      data: JSON.stringify({ locale: 'en' }),
    })

    expect(accepted.status()).toBe(200)
    expect(await accepted.json()).toEqual({ ok: true })
  })

  test('POST /api/auth/session/refresh rejects >1 MiB bodies with 413 and admits in-limit requests', async ({ request }) => {
    const rejected = await request.fetch(`${BASE_URL}/api/auth/session/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      data: buildOversizedJson({ refreshToken: 'test-token' }),
    })

    expect(rejected.status()).toBe(413)
    expect(await rejected.json()).toEqual({ ok: false, error: 'payload_too_large' })

    const admitted = await request.fetch(`${BASE_URL}/api/auth/session/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      data: JSON.stringify({ refreshToken: 'invalid-refresh-token-for-boundary-check' }),
    })

    expect(admitted.status()).toBe(401)
    const admittedBody = await admitted.json()
    expect(admittedBody).toMatchObject({ ok: false })
    expect(admittedBody.error).not.toBe('payload_too_large')
  })

  test('POST /api/customer_accounts/password/reset-request rejects >1 MiB bodies with 413 and accepts in-limit requests', async ({ request }) => {
    const rejected = await request.fetch(`${BASE_URL}/api/customer_accounts/password/reset-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      data: buildOversizedJson({ email: 'nobody-boundary@example.test' }),
    })

    expect(rejected.status()).toBe(413)
    expect(await rejected.json()).toEqual({ ok: false, error: 'payload_too_large' })

    const accepted = await request.fetch(`${BASE_URL}/api/customer_accounts/password/reset-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      data: JSON.stringify({ email: 'nobody-boundary@example.test' }),
    })

    expect(accepted.status()).toBe(200)
    expect(await accepted.json()).toEqual({ ok: true })
  })
})

import { expect, test } from '@playwright/test'

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000'
const OVER_LIMIT_BYTES = 1024 * 1024 + 256

test.describe('TC-SSO-012: OIDC form_post callback and HRD public request body limits', () => {
  test('POST /api/sso/callback/oidc rejects >1 MiB form_post bodies with 413 and admits in-limit form_post callbacks', async ({ request }) => {
    const oversizedForm = `code=test-code&state=${'s'.repeat(OVER_LIMIT_BYTES)}`

    const rejected = await request.fetch(`${BASE_URL}/api/sso/callback/oidc`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      data: oversizedForm,
      maxRedirects: 0,
    })

    expect(rejected.status()).toBe(413)
    expect(await rejected.json()).toEqual({ error: 'payload_too_large' })

    const admitted = await request.fetch(`${BASE_URL}/api/sso/callback/oidc`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      data: 'code=test-code&state=test-state',
      maxRedirects: 0,
    })

    expect(admitted.status()).toBeGreaterThanOrEqual(300)
    expect(admitted.status()).toBeLessThan(400)
    expect(admitted.headers()['location']).toContain('/login?error=sso_state_missing')
  })

  test('POST /api/sso/hrd rejects >1 MiB JSON bodies with 413 and accepts in-limit lookups', async ({ request }) => {
    const rejected = await request.fetch(`${BASE_URL}/api/sso/hrd`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      data: JSON.stringify({
        email: 'user@example.test',
        padding: 'x'.repeat(OVER_LIMIT_BYTES),
      }),
    })

    expect(rejected.status()).toBe(413)
    expect(await rejected.json()).toEqual({ error: 'payload_too_large' })

    const accepted = await request.fetch(`${BASE_URL}/api/sso/hrd`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      data: JSON.stringify({ email: 'user@example.test' }),
    })

    expect(accepted.status()).toBe(200)
    expect(await accepted.json()).toMatchObject({ hasSso: false })
  })
})

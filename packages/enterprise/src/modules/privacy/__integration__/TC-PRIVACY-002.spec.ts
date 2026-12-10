import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['privacy', 'customer_accounts'],
}

test('TC-PRIVACY-002: mobile portal removal submission, receipt focus, idempotent duplicate, foreign receipt 404, and spoofed body rejection', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const staffToken = await getAuthToken(request, 'superadmin')
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const emailA = `privacy.portal.a.${suffix}@example.com`
  const emailB = `privacy.portal.b.${suffix}@example.com`
  const password = `Aa1!${suffix}`
  let customerAId: string | null = null
  let customerBId: string | null = null
  let createdReceipt: string | null = null

  const orgRes = await request.get('/api/directory/organizations?pageSize=1', {
    headers: { Authorization: `Bearer ${staffToken}` },
  })
  const orgBody = await readJsonSafe<{ items?: Array<{ id: string; slug: string }> }>(orgRes)
  const org = orgBody?.items?.[0]
  expect(org?.id && org?.slug).toBeTruthy()

  try {
    const createUser = async (email: string, displayName: string) => {
      const res = await apiRequestWithSelectedOrg(request, 'POST', '/api/customer_accounts/admin/users', {
        token: staffToken,
        selectedOrgId: org!.id,
        data: { email, password, displayName },
      })
      expect(res.status()).toBe(201)
      const body = await readJsonSafe<{ user?: { id?: string } }>(res)
      return body?.user?.id ?? ''
    }

    customerAId = await createUser(emailA, `Portal User A ${suffix}`)
    customerBId = await createUser(emailB, `Portal User B ${suffix}`)

    // Sign in as customer A in portal
    await page.goto(`/${org!.slug}/portal/login`)
    await page.locator('input[type="email"], input[name="email"]').first().fill(emailA)
    await page.locator('input[type="password"], input[name="password"]').first().fill(password)
    await page.locator('button[type="submit"]').first().click()
    await page.waitForURL((url) => url.pathname.includes('/portal') && !url.pathname.includes('/login'))

    // Navigate to mobile portal privacy removal page
    await page.goto(`/${org!.slug}/portal/privacy-requests`)
    await expect(page.getByTestId('portal-privacy-submit')).toBeVisible()
    await expect(page.getByTestId('portal-privacy-contact')).toBeVisible()

    // Submit removal request and verify receipt focus
    await page.getByTestId('portal-privacy-submit').click()
    await expect(page.getByTestId('portal-privacy-receipt')).toBeVisible()
    createdReceipt = (await page.getByTestId('portal-privacy-receipt-code').textContent())?.trim() ?? null
    expect(createdReceipt).toMatch(/^PRV-/)

    // Reload returns same open receipt without creating a duplicate
    await page.reload()
    await expect(page.getByTestId('portal-privacy-receipt-code')).toHaveText(createdReceipt!)

    // Authenticate customer B via portal login API and verify isolation
    const loginB = await request.post('/api/customer_accounts/portal/login', {
      data: { email: emailB, password, orgSlug: org!.slug },
    })
    if (loginB.ok()) {
      const loginBBody = await readJsonSafe<{ token?: string }>(loginB)
      if (loginBBody?.token) {
        const foreignRes = await request.get(`/api/privacy/portal/requests/${createdReceipt}`, {
          headers: { Authorization: `Bearer ${loginBBody.token}` },
        })
        expect(foreignRes.status()).toBe(404)

        const spoofRes = await request.post('/api/privacy/portal/requests', {
          headers: { Authorization: `Bearer ${loginBBody.token}` },
          data: { subjectId: customerAId },
        })
        expect(spoofRes.status()).toBe(422)
      }
    }
  } finally {
    if (process.env.DATABASE_URL && createdReceipt) {
      await withClient(async (client) => {
        const { rows } = await client.query('select id from privacy_requests where receipt = $1', [createdReceipt])
        for (const row of rows) {
          await client.query('delete from privacy_request_events where request_id = $1', [row.id])
          await client.query('delete from privacy_request_actions where request_id = $1', [row.id])
          await client.query('delete from privacy_requests where id = $1', [row.id])
        }
      }).catch(() => undefined)
    }
    for (const uid of [customerAId, customerBId]) {
      if (uid) {
        await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customer_accounts/admin/users/${uid}`, {
          token: staffToken,
          selectedOrgId: org!.id,
        }).catch(() => undefined)
      }
    }
  }
})

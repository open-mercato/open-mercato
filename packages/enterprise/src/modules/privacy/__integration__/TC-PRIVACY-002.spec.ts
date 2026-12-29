import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { portalCookieHeaders, portalLogin } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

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
  let roleId: string | null = null
  let createdReceipt: string | null = null
  const consoleErrors: string[] = []
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('pageerror', (err) => consoleErrors.push(String(err)))

  const { tenantId } = getTokenContext(await getAuthToken(request, 'admin'))
  const organizationId = await createOrganizationFixture(request, staffToken, {
    name: `QA Privacy Portal ${suffix}`,
    tenantId,
  })

  const staffRequest = (method: string, path: string, data?: unknown) =>
    apiRequest(request, method, path, {
      token: staffToken,
      headers: { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` },
      data,
    })

  try {
    const orgRes = await apiRequest(
      request,
      'GET',
      `/api/directory/organizations?view=manage&ids=${encodeURIComponent(organizationId)}&tenantId=${encodeURIComponent(tenantId)}`,
      { token: staffToken },
    )
    expect(orgRes.ok()).toBeTruthy()
    const orgBody = await readJsonSafe<{ items?: Array<{ slug?: string | null }> }>(orgRes)
    const orgSlug = orgBody?.items?.[0]?.slug
    if (!orgSlug) throw new Error('[internal] Organization fixture has no portal slug')

    const roleRes = await staffRequest('POST', '/api/customer_accounts/admin/roles', {
      name: `QA Privacy Portal ${suffix}`,
      slug: `qa-privacy-portal-${suffix}`,
    })
    expect(roleRes.status()).toBe(201)
    const roleBody = await readJsonSafe<{ role?: { id?: string } }>(roleRes)
    roleId = roleBody?.role?.id ?? null
    if (!roleId) throw new Error('[internal] Portal role fixture has no ID')
    const aclRes = await staffRequest('PUT', `/api/customer_accounts/admin/roles/${roleId}/acl`, {
      features: ['portal.privacy_requests.submit'],
    })
    expect(aclRes.ok()).toBeTruthy()

    const createUser = async (email: string, displayName: string) => {
      const res = await staffRequest('POST', '/api/customer_accounts/admin/users', {
        email,
        password,
        displayName,
        roleIds: [roleId],
      })
      expect(res.status()).toBe(201)
      const body = await readJsonSafe<{ user?: { id?: string } }>(res)
      return body?.user?.id ?? ''
    }

    customerAId = await createUser(emailA, `Portal User A ${suffix}`)
    customerBId = await createUser(emailB, `Portal User B ${suffix}`)

    // Sign in as customer A in portal
    await page.goto(`/${orgSlug}/portal/login`)
    await page.locator('input[type="email"], input[name="email"]').first().fill(emailA)
    await page.locator('input[type="password"], input[name="password"]').first().fill(password)
    await page.locator('button[type="submit"]').first().click()
    await page.waitForURL((url) => url.pathname.includes('/portal') && !url.pathname.includes('/login'))

    // Navigate to mobile portal privacy removal page
    await page.goto(`/${orgSlug}/portal/privacy-requests`)
    await expect(page.getByTestId('portal-privacy-submit')).toBeVisible()
    await expect(page.getByTestId('portal-privacy-contact')).toBeVisible()

    // Submit removal request and verify receipt focus
    await page.getByTestId('portal-privacy-submit').click()
    const receipt = page.getByTestId('portal-privacy-receipt')
    await expect(receipt).toBeVisible()
    await expect(receipt).toBeFocused()
    createdReceipt = (await page.getByTestId('portal-privacy-receipt-code').textContent())?.trim() ?? null
    expect(createdReceipt).toMatch(/^PRV-/)

    // Reload returns same open receipt without creating a duplicate
    await page.reload()
    await expect(page.getByTestId('portal-privacy-receipt-code')).toHaveText(createdReceipt!)

    const sessionB = await portalLogin(request, { email: emailB, password, tenantId })
    const foreignRes = await request.get(`/api/privacy/portal/requests/${createdReceipt}`, {
      headers: portalCookieHeaders(sessionB),
    })
    expect(foreignRes.status()).toBe(404)

    const spoofRes = await request.post('/api/privacy/portal/requests', {
      headers: portalCookieHeaders(sessionB, {
        Origin: new URL(foreignRes.url()).origin,
        'Idempotency-Key': `spoof-${suffix}`,
      }),
      data: { subjectId: customerAId },
    })
    expect(spoofRes.status()).toBe(422)

    // Wrong Origin rejected with 403 on both POST and GET
    const badOriginPost = await request.post('/api/privacy/portal/requests', {
      headers: portalCookieHeaders(sessionB, {
        Origin: 'https://evil.example.net',
        'Idempotency-Key': `bad-origin-${suffix}`,
      }),
      data: {},
    })
    expect(badOriginPost.status()).toBe(403)

    const badOriginGet = await request.get(`/api/privacy/portal/requests/${createdReceipt}`, {
      headers: portalCookieHeaders(sessionB, { Origin: 'https://evil.example.net' }),
    })
    expect(badOriginGet.status()).toBe(403)

    // Duplicate POST by customer A returns 200 with existing receipt
    const sessionA = await portalLogin(request, { email: emailA, password, tenantId })
    const dupRes = await request.post('/api/privacy/portal/requests', {
      headers: portalCookieHeaders(sessionA, {
        Origin: new URL(foreignRes.url()).origin,
        'Idempotency-Key': `dup-a-${suffix}`,
      }),
      data: {},
    })
    expect(dupRes.status()).toBe(200)
    const dupBody = await readJsonSafe<{ receipt?: string }>(dupRes)
    expect(dupBody?.receipt).toBe(createdReceipt)

    const hydrationErrors = consoleErrors.filter((line) => /hydration|mismatch/i.test(line))
    expect(hydrationErrors).toEqual([])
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
        await staffRequest('DELETE', `/api/customer_accounts/admin/users/${uid}`).catch(() => undefined)
      }
    }
    if (roleId) {
      await staffRequest('DELETE', `/api/customer_accounts/admin/roles/${roleId}`).catch(() => undefined)
    }
    await deleteOrganizationIfExists(request, staffToken, organizationId)
  }
})

import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createCustomerCompanyFixture,
  createCustomerRoleFixture,
  createCustomerUserFixture,
  deleteCustomerCompanyFixture,
  deleteCustomerRoleFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createClaimFixture, deleteClaimIfExists, uniqueLabel } from './helpers'

test('TC-WC-9410: portal claims with the same timestamp are listed once in claim ID order', async ({ request, page, baseURL }, testInfo) => {
  if (!baseURL) throw new Error('[internal] The integration runner must configure the portal base URL')
  const adminToken = await getAuthToken(request, 'admin')
  const { tenantId, organizationId } = getTokenContext(adminToken)
  let companyId: string | null = null
  let roleId: string | null = null
  let userId: string | null = null
  const claimIds: string[] = []
  const claimNumbers = new Map<string, string>()

  try {
    companyId = await createCustomerCompanyFixture(request, adminToken, uniqueLabel('TC-WC-9410 claims customer'))
    roleId = (await createCustomerRoleFixture(request, adminToken, { features: ['portal.warranty_claims.view'] })).id
    const user = await createCustomerUserFixture(request, adminToken, { customerEntityId: companyId, roleIds: [roleId] })
    userId = user.id

    for (const reference of ['first', 'second', 'third']) {
      const claim = await createClaimFixture(
        request,
        adminToken,
        { claimType: 'warranty', customerId: companyId, externalRef: uniqueLabel(`TC-WC-9410 ${reference}`) },
        (id) => claimIds.push(id),
      )
      if (!claim.id || !claim.claimNumber) throw new Error('[internal] The claim fixture must provide an ID and claim number')
      claimNumbers.set(claim.id, claim.claimNumber)
    }

    const alignedClaims = await withClient((client) => client.query(
      'update warranty_claims set created_at = $1 where id = any($2::uuid[]) and tenant_id = $3 and organization_id = $4',
      [new Date('2026-01-15T09:30:00Z'), claimIds, tenantId, organizationId],
    ))
    expect(alignedClaims.rowCount, 'every claim must share the same creation timestamp').toBe(3)

    const session = await portalLogin(request, { email: user.email, password: user.password, tenantId })
    const expectedIds = [...claimIds].sort().reverse()
    for (const pageNumber of [1, 2]) {
      const response = await request.get(`/api/warranty_claims/portal/claims?page=${pageNumber}&pageSize=2`, {
        headers: portalCookieHeaders(session),
      })
      expect(response.status(), `portal claims page ${pageNumber} should load`).toBe(200)
      const body = await readJsonSafe<{ items: Array<{ id: string }>; total: number; totalPages: number }>(response)
      expect(body).toMatchObject({ total: 3, totalPages: 2 })
      expect(body?.items.map((item) => item.id)).toEqual(expectedIds.slice((pageNumber - 1) * 2, pageNumber * 2))
    }

    const organization = await apiRequest(
      request,
      'GET',
      `/api/directory/organizations?view=manage&ids=${encodeURIComponent(organizationId)}&tenantId=${encodeURIComponent(tenantId)}`,
      { token: adminToken },
    )
    expect(organization.status()).toBe(200)
    const slug = (await readJsonSafe<{ items?: Array<{ slug?: string }> }>(organization))?.items?.[0]?.slug
    if (!slug) throw new Error('[internal] The test organization must have a portal slug')

    await page.context().addCookies([
      { name: 'customer_auth_token', value: session.authToken, url: baseURL, sameSite: 'Lax' },
      { name: 'customer_session_token', value: session.sessionToken, url: baseURL, sameSite: 'Lax' },
    ])
    await page.goto(`/${slug}/portal/claims`)
    const rows = page.getByRole('table').getByRole('row').filter({ hasNot: page.getByRole('columnheader') })
    await expect(rows).toHaveCount(expectedIds.length)
    for (const [index, id] of expectedIds.entries()) {
      await expect(rows.nth(index)).toContainText(claimNumbers.get(id)!)
    }
    await testInfo.attach('portal-claims-order', { body: await page.screenshot(), contentType: 'image/png' })
  } finally {
    for (const claimId of claimIds) await deleteClaimIfExists(request, adminToken, claimId)
    await deleteCustomerUserFixture(request, adminToken, userId)
    await deleteCustomerRoleFixture(request, adminToken, roleId)
    await deleteCustomerCompanyFixture(request, adminToken, companyId)
  }
})

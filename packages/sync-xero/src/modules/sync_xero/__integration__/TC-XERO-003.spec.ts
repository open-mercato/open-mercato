import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { createCompanyFixture } from '@open-mercato/core/helpers/integration/crmFixtures'
import {
  closeXeroSeamOrganization,
  deleteByIdOrThrow,
  deleteRoleAclInDb,
  openXeroSeamOrganization,
  startXeroSeam,
  runCleanupSteps,
  signInToOrganization,
  type XeroSeamOrganization,
} from './helpers/xeroSeamOrganization'
import { isXeroTestFakesAvailable, seedXeroFakes } from './helpers/xeroTestFakes'

const XERO_ORGANISATION = { tenantId: 'a1b2c3d4-0000-4000-8000-0000000000a1', connectionId: 'c1c1c1c1-0000-4000-8000-0000000000c1', name: 'Demo Company (Global)' }
const CONTACT_ID = 'c0ffee00-0000-4000-8000-000000000003'
const PASSWORD = 'StrongSecret123!'

async function openCompany(page: Page, companyId: string, displayName: string): Promise<void> {
  await page.goto(`/backend/customers/companies-v2/${companyId}`, { waitUntil: 'domcontentloaded' })
  await expect(page.getByText(displayName).first()).toBeVisible({ timeout: 30_000 })
}

async function readStatus(request: APIRequestContext, path: string, token: string): Promise<number> {
  return (await apiRequest(request, 'GET', path, { token })).status()
}

/**
 * TC-XERO-003: the Xero badge on the Company page. A user who holds customers.companies.view but
 * not integrations.view sees "Xero · linked since …" with a link to the Contact in Xero on a
 * Company with a Xero mapping, and no badge on a Company without one. A user of another
 * organization in the tenant cannot read that link. Every Company, user and seam row lives in
 * throwaway organizations the spec creates and removes. Paths: companies/[id], the badge widget.
 */
test.describe('TC-XERO-003: the Xero badge on the Company page', () => {
  test.describe.configure({ timeout: 180_000 })

  let adminToken = ''
  let roleId: string | null = null
  let userId: string | null = null
  let home: XeroSeamOrganization | null = null
  let outsider: XeroSeamOrganization | null = null
  const companyIds: string[] = []

  async function openHome(request: APIRequestContext): Promise<XeroSeamOrganization & { token: string }> {
    const organization = await openXeroSeamOrganization(request, adminToken, 'TC-XERO-003', ['customers.companies.view', 'customers.companies.manage'])
    if (!organization) throw new Error('[internal] TC-XERO-003 runs without its throwaway organization')
    home = organization
    return organization
  }

  test.beforeEach(async ({ request }) => {
    adminToken = await getAuthToken(request, 'admin')
    test.skip(!(await isXeroTestFakesAvailable(request, adminToken)), 'OM_ENABLE_TEST_OAUTH_GRANTS is off in the app under test')
  })

  test.afterEach(async ({ request }) => {
    const [other, organization, viewerId, viewerRoleId] = [outsider, home, userId, roleId]
    const companies = companyIds.splice(0)
    outsider = null
    home = null
    userId = null
    roleId = null
    await runCleanupSteps('TC-XERO-003 teardown', [
      () => closeXeroSeamOrganization(request, adminToken, other),
      ...companies.map((companyId) => () => deleteByIdOrThrow(request, organization?.token ?? null, '/api/customers/companies', companyId)),
      () => deleteByIdOrThrow(request, adminToken, '/api/auth/users', viewerId),
      () => deleteByIdOrThrow(request, adminToken, '/api/auth/roles', viewerRoleId),
      () => deleteRoleAclInDb(viewerRoleId),
      () => closeXeroSeamOrganization(request, adminToken, organization),
    ])
  })

  test('shows the badge on a mapped Company to a user without integrations.view, and none on an unmapped one', async ({ page, request }) => {
    const stamp = Date.now()
    const organization = await openHome(request)
    const token = organization.token
    const mappedName = `QA Xero badge ${stamp}`
    const plainName = `QA Xero plain ${stamp}`
    const mappedId = await createCompanyFixture(request, token, mappedName)
    companyIds.push(mappedId)
    const plainId = await createCompanyFixture(request, token, plainName)
    companyIds.push(plainId)

    await startXeroSeam(request, organization)
    await seedXeroFakes(request, token, {
      organisations: [XERO_ORGANISATION],
      mappings: [{ localId: mappedId, externalId: `${XERO_ORGANISATION.tenantId}:${CONTACT_ID}` }],
    })

    roleId = await createRoleFixture(request, adminToken, { name: `qa-xero-badge-${stamp}` })
    await setRoleAclFeatures(request, adminToken, { roleId, features: ['customers.companies.view'] })
    const email = `qa-xero-badge-${stamp}@test.invalid`
    userId = await createUserFixture(request, adminToken, { email, password: PASSWORD, organizationId: organization.organizationId, roles: [roleId] })

    const viewerToken = await getAuthToken(request, email, PASSWORD)
    expect(await readStatus(request, '/api/sync_xero/connection', viewerToken)).toBe(403)
    const badgeResponse = await apiRequest(request, 'GET', `/api/sync_xero/companies/${mappedId}`, { token: viewerToken })
    expect(badgeResponse.status()).toBe(200)
    expect(await badgeResponse.json()).toMatchObject({ link: { externalUrl: `https://go.xero.com/Contacts/View/${CONTACT_ID}` } })
    const plainResponse = await apiRequest(request, 'GET', `/api/sync_xero/companies/${plainId}`, { token: viewerToken })
    expect(await plainResponse.json()).toEqual({ link: null })

    await signInToOrganization(page, { email, password: PASSWORD }, organization)
    await openCompany(page, mappedId, mappedName)
    const badge = page.getByTestId('sync-xero-company-badge')
    await expect(badge).toBeVisible({ timeout: 30_000 })
    await expect(badge).toContainText('Xero · linked since')
    await expect(badge.getByRole('link', { name: 'Open the contact in Xero' })).toHaveAttribute('href', `https://go.xero.com/Contacts/View/${CONTACT_ID}`)

    const plainBadgeCall = page.waitForResponse((response) => response.url().includes(`/api/sync_xero/companies/${plainId}`), { timeout: 30_000 })
    await openCompany(page, plainId, plainName)
    expect((await plainBadgeCall).status()).toBe(200)
    await expect(page.getByTestId('sync-xero-company-badge')).toHaveCount(0)
  })

  test('answers 404 for a mapped Company of another organization', async ({ request }) => {
    const organization = await openHome(request)
    const token = organization.token
    const mappedId = await createCompanyFixture(request, token, `QA Xero scope ${Date.now()}`)
    companyIds.push(mappedId)
    await startXeroSeam(request, organization)
    await seedXeroFakes(request, token, {
      organisations: [XERO_ORGANISATION],
      mappings: [{ localId: mappedId, externalId: `${XERO_ORGANISATION.tenantId}:${CONTACT_ID}` }],
    })
    const ownerResponse = await apiRequest(request, 'GET', `/api/sync_xero/companies/${mappedId}`, { token })
    expect(ownerResponse.status()).toBe(200)
    expect(await ownerResponse.json()).toMatchObject({ link: { externalUrl: `https://go.xero.com/Contacts/View/${CONTACT_ID}` } })

    const other = await openXeroSeamOrganization(request, adminToken, 'TC-XERO-003 outsider', ['customers.companies.view'])
    if (!other) throw new Error('[internal] TC-XERO-003 runs without its outsider organization')
    outsider = other

    const wrongScopeResponse = await apiRequest(request, 'GET', `/api/sync_xero/companies/${mappedId}`, { token: other.token })
    expect(wrongScopeResponse.status()).toBe(404)
    expect(await wrongScopeResponse.text()).not.toContain(CONTACT_ID)
  })
})

import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  cancelThenDeleteClaimIfPossible,
  createClaimFixture,
  submitAndExpect,
  uniqueLabel,
} from './helpers'

async function loginAsScopedUser(
  page: Page,
  email: string,
  password: string,
  tenantId: string,
  organizationId: string,
  baseURL?: string,
): Promise<void> {
  const form = new URLSearchParams()
  form.set('email', email)
  form.set('password', password)
  const response = await page.request.post('/api/auth/login', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    data: form.toString(),
  })
  expect(response.ok(), `login should succeed for ${email}: ${response.status()}`).toBeTruthy()
  const baseUrl = baseURL || process.env.BASE_URL || 'http://localhost:3000'
  await page.context().addCookies([
    { name: 'om_demo_notice_ack', value: 'ack', url: baseUrl, sameSite: 'Lax' as const },
    { name: 'om_cookie_notice_ack', value: 'ack', url: baseUrl, sameSite: 'Lax' as const },
    { name: 'om_enterprise_gdpr_notice_ack', value: 'ack', url: baseUrl, sameSite: 'Lax' as const },
    { name: 'om_feedback_suppress', value: '1', url: baseUrl, sameSite: 'Lax' as const },
    { name: 'om_selected_tenant', value: tenantId, url: baseUrl, sameSite: 'Lax' as const },
    { name: 'om_selected_org', value: organizationId, url: baseUrl, sameSite: 'Lax' as const },
  ])
}

async function waitForFeatureCheckAndList(page: Page, url: string): Promise<void> {
  const featureCheckPromise = page.waitForResponse((response) => {
    if (response.request().method() !== 'POST') return false
    if (new URL(response.url()).pathname !== '/api/auth/feature-check') return false
    if (!response.ok()) return false
    const body = response.request().postData() ?? ''
    return body.includes('warranty_claims.claim.create') && body.includes('warranty_claims.claim.manage')
  })
  await page.goto(url)
  await featureCheckPromise
}

test.describe('TC-WC-15022: warranty claims list action permission gating', () => {
  const stamp = uniqueLabel('wc-15022')
  const viewer = { email: `${stamp}-viewer@test.invalid`, password: `Valid1!${randomUUID()}` }
  const creator = { email: `${stamp}-creator@test.invalid`, password: `Valid1!${randomUUID()}` }
  const manager = { email: `${stamp}-manager@test.invalid`, password: `Valid1!${randomUUID()}` }
  const fullUser = { email: `${stamp}-full@test.invalid`, password: `Valid1!${randomUUID()}` }

  let adminToken: string
  let tenantId: string
  let organizationId: string
  let emptyOrgId: string | null = null
  let claimId: string | null = null
  let claimNumber: string
  let viewerRoleId: string | null = null
  let creatorRoleId: string | null = null
  let managerRoleId: string | null = null
  let fullRoleId: string | null = null
  const userIds: string[] = []

  test.beforeAll(async ({ request }) => {
    adminToken = await getAuthToken(request, 'admin')
    const scope = getTokenContext(adminToken)
    tenantId = scope.tenantId
    organizationId = scope.organizationId

    emptyOrgId = await createOrganizationFixture(request, adminToken, {
      name: `WC15022 Empty Org ${stamp}`,
      tenantId,
    })

    const claim = await createClaimFixture(request, adminToken, {
      claimType: 'warranty',
      customerName: `QA List Permissions ${stamp}`,
      reasonCode: 'defective',
      currencyCode: 'USD',
      lines: [{ lineNo: 1, productName: `QA List Part ${stamp}`, qtyClaimed: 1 }],
    })
    claimId = claim.id!
    expect(claim.claimNumber, 'fixture claim should have a claim number').toBeTruthy()
    claimNumber = claim.claimNumber!
    await submitAndExpect(request, adminToken, claim)

    viewerRoleId = await createRoleFixture(request, adminToken, { tenantId, name: `WC15022 Viewer ${stamp}` })
    await setRoleAclFeatures(request, adminToken, {
      roleId: viewerRoleId,
      features: ['warranty_claims.claim.view'],
      organizations: [organizationId, emptyOrgId],
    })
    userIds.push(await createUserFixture(request, adminToken, {
      email: viewer.email,
      password: viewer.password,
      organizationId,
      roles: [viewerRoleId],
      name: 'WC15022 Viewer',
    }))

    creatorRoleId = await createRoleFixture(request, adminToken, { tenantId, name: `WC15022 Creator ${stamp}` })
    await setRoleAclFeatures(request, adminToken, {
      roleId: creatorRoleId,
      features: ['warranty_claims.claim.view', 'warranty_claims.claim.create'],
      organizations: [organizationId, emptyOrgId],
    })
    userIds.push(await createUserFixture(request, adminToken, {
      email: creator.email,
      password: creator.password,
      organizationId,
      roles: [creatorRoleId],
      name: 'WC15022 Creator',
    }))

    managerRoleId = await createRoleFixture(request, adminToken, { tenantId, name: `WC15022 Manager ${stamp}` })
    await setRoleAclFeatures(request, adminToken, {
      roleId: managerRoleId,
      features: ['warranty_claims.claim.view', 'warranty_claims.claim.manage'],
      organizations: [organizationId],
    })
    userIds.push(await createUserFixture(request, adminToken, {
      email: manager.email,
      password: manager.password,
      organizationId,
      roles: [managerRoleId],
      name: 'WC15022 Manager',
    }))

    fullRoleId = await createRoleFixture(request, adminToken, { tenantId, name: `WC15022 Full ${stamp}` })
    await setRoleAclFeatures(request, adminToken, {
      roleId: fullRoleId,
      features: ['warranty_claims.*'],
      organizations: [organizationId],
    })
    userIds.push(await createUserFixture(request, adminToken, {
      email: fullUser.email,
      password: fullUser.password,
      organizationId,
      roles: [fullRoleId],
      name: 'WC15022 Full',
    }))
  })

  test.afterAll(async ({ request }) => {
    for (const userId of userIds) {
      await deleteUserIfExists(request, adminToken, userId)
    }
    await deleteRoleIfExists(request, adminToken, viewerRoleId)
    await deleteRoleIfExists(request, adminToken, creatorRoleId)
    await deleteRoleIfExists(request, adminToken, managerRoleId)
    await deleteRoleIfExists(request, adminToken, fullRoleId)
    await cancelThenDeleteClaimIfPossible(request, adminToken, claimId)
    await deleteOrganizationIfExists(request, adminToken, emptyOrgId)
  })

  test('view-only user sees only Open, Open in new tab, and Export on the claims list', async ({ page, baseURL }) => {
    await loginAsScopedUser(page, viewer.email, viewer.password, tenantId, organizationId, baseURL)
    await waitForFeatureCheckAndList(page, `/backend/warranty_claims?search=${encodeURIComponent(claimNumber)}`)

    const mainContent = page.locator('#main-content')
    const row = mainContent.getByRole('row').filter({ hasText: claimNumber })
    await expect(row).toBeVisible()
    await expect(mainContent.getByRole('link', { name: 'New claim' })).toHaveCount(0)
    await expect(mainContent.getByRole('button', { name: /Export/i })).toBeVisible()
    await expect(row.getByRole('checkbox')).toHaveCount(0)
    await expect(mainContent.getByRole('button', { name: 'Assign selected' })).toHaveCount(0)
    await expect(mainContent.getByRole('button', { name: 'Start review for selected' })).toHaveCount(0)
    await expect(mainContent.getByRole('button', { name: 'Cancel selected' })).toHaveCount(0)

    await row.getByRole('button', { name: 'Open actions' }).click()
    const menu = page.getByRole('menu')
    await expect(menu.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: 'Open in new tab', exact: true })).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: 'Assign', exact: true })).toHaveCount(0)
    await expect(menu.getByRole('menuitem', { name: 'Assign to me', exact: true })).toHaveCount(0)
    await expect(menu.getByRole('menuitem', { name: 'Start review', exact: true })).toHaveCount(0)
    await expect(menu.getByRole('menuitem', { name: 'Cancel claim', exact: true })).toHaveCount(0)
  })

  test('view-only user sees no New claim button in the empty state', async ({ page, baseURL }) => {
    await loginAsScopedUser(page, viewer.email, viewer.password, tenantId, emptyOrgId!, baseURL)
    await waitForFeatureCheckAndList(page, '/backend/warranty_claims')

    const mainContent = page.locator('#main-content')
    await expect(mainContent.getByText('No claims yet')).toBeVisible()
    await expect(mainContent.getByRole('link', { name: 'New claim' })).toHaveCount(0)
  })

  test('create-only user sees New claim but no manage row or bulk actions', async ({ page, baseURL }) => {
    await loginAsScopedUser(page, creator.email, creator.password, tenantId, organizationId, baseURL)
    await waitForFeatureCheckAndList(page, `/backend/warranty_claims?search=${encodeURIComponent(claimNumber)}`)

    const mainContent = page.locator('#main-content')
    const row = mainContent.getByRole('row').filter({ hasText: claimNumber })
    await expect(row).toBeVisible()
    await expect(mainContent.getByRole('link', { name: 'New claim' })).toBeVisible()
    await expect(row.getByRole('checkbox')).toHaveCount(0)

    await row.getByRole('button', { name: 'Open actions' }).click()
    const menu = page.getByRole('menu')
    await expect(menu.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: 'Open in new tab', exact: true })).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: 'Assign', exact: true })).toHaveCount(0)
    await expect(menu.getByRole('menuitem', { name: 'Assign to me', exact: true })).toHaveCount(0)
    await expect(menu.getByRole('menuitem', { name: 'Start review', exact: true })).toHaveCount(0)
    await expect(menu.getByRole('menuitem', { name: 'Cancel claim', exact: true })).toHaveCount(0)
  })

  test('manage-only user sees row and bulk actions but not New claim', async ({ page, baseURL }) => {
    await loginAsScopedUser(page, manager.email, manager.password, tenantId, organizationId, baseURL)
    await waitForFeatureCheckAndList(page, `/backend/warranty_claims?search=${encodeURIComponent(claimNumber)}`)

    const mainContent = page.locator('#main-content')
    const row = mainContent.getByRole('row').filter({ hasText: claimNumber })
    await expect(row).toBeVisible()
    await expect(mainContent.getByRole('link', { name: 'New claim' })).toHaveCount(0)

    await row.getByRole('button', { name: 'Open actions' }).click()
    const menu = page.getByRole('menu')
    await expect(menu.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: 'Open in new tab', exact: true })).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: 'Assign', exact: true })).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: 'Assign to me', exact: true })).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: 'Start review', exact: true })).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: 'Cancel claim', exact: true })).toBeVisible()
    await page.keyboard.press('Escape')

    await row.getByRole('checkbox').click()
    await expect(mainContent.getByRole('button', { name: 'Assign selected' })).toBeVisible()
    await expect(mainContent.getByRole('button', { name: 'Start review for selected' })).toBeVisible()
    await expect(mainContent.getByRole('button', { name: 'Cancel selected' })).toBeVisible()
  })

  test('user with wildcard warranty_claims.* sees New claim, row actions, and bulk actions', async ({ page, baseURL }) => {
    await loginAsScopedUser(page, fullUser.email, fullUser.password, tenantId, organizationId, baseURL)
    await waitForFeatureCheckAndList(page, `/backend/warranty_claims?search=${encodeURIComponent(claimNumber)}`)

    const mainContent = page.locator('#main-content')
    const row = mainContent.getByRole('row').filter({ hasText: claimNumber })
    await expect(row).toBeVisible()
    await expect(mainContent.getByRole('link', { name: 'New claim' })).toBeVisible()
    await expect(mainContent.getByRole('button', { name: /Export/i })).toBeVisible()

    await row.getByRole('button', { name: 'Open actions' }).click()
    const menu = page.getByRole('menu')
    await expect(menu.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: 'Open in new tab', exact: true })).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: 'Assign', exact: true })).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: 'Assign to me', exact: true })).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: 'Start review', exact: true })).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: 'Cancel claim', exact: true })).toBeVisible()
    await page.keyboard.press('Escape')

    await row.getByRole('checkbox').click()
    await expect(mainContent.getByRole('button', { name: 'Assign selected' })).toBeVisible()
    await expect(mainContent.getByRole('button', { name: 'Start review for selected' })).toBeVisible()
    await expect(mainContent.getByRole('button', { name: 'Cancel selected' })).toBeVisible()
  })
})

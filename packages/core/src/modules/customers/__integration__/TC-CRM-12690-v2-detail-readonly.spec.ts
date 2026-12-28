import { expect, test, type Page, type Response } from '@playwright/test'
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices, setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { createUserFixture, deleteUserIfExists, setUserAclVisibility } from '@open-mercato/core/helpers/integration/authFixtures'
import {
  createCompanyFixture,
  createDealFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'customers', 'dashboards', 'directory'],
}

function trackApiForbiddenResponses(page: Page): string[] {
  const forbidden: string[] = []
  const onResponse = (response: Response) => {
    if (response.status() !== 403) return
    try {
      const url = new URL(response.url())
      if (url.pathname.startsWith('/api/')) {
        forbidden.push(`${response.request().method()} ${url.pathname}${url.search}`)
      }
    } catch {
      forbidden.push(`${response.request().method()} ${response.url()}`)
    }
  }
  page.on('response', onResponse)
  return forbidden
}

test('company v2 detail page enforces read-only UI with zero 403s for view-only users', async ({ page, request }, testInfo) => {
  test.setTimeout(120_000)
  const [setupToken, adminToken] = await Promise.all([
    withCredentialIsolatedRequest((login) => getAuthToken(login, 'superadmin')),
    withCredentialIsolatedRequest((login) => getAuthToken(login, 'admin')),
  ])
  const organizationId = expectId(getTokenContext(adminToken).organizationId, 'Tenant admin organization')
  const stamp = `co-v2-${Date.now()}-${testInfo.retry}`
  const email = `viewer-${stamp}@example.org`
  const password = 'Integration-CRM-Viewer-12690!'
  const companyName = `QA Company ${stamp}`
  let userId: string | null = null
  let companyId: string | null = null
  let personId: string | null = null
  let dealId: string | null = null

  try {
    userId = await createUserFixture(request, setupToken, { email, password, organizationId, roles: [] })
    await setUserAclVisibility(request, setupToken, {
      userId,
      organizations: [organizationId],
      features: ['customers.companies.view', 'customers.activities.view'],
    })
    companyId = await createCompanyFixture(request, adminToken, companyName)
    personId = await createPersonFixture(request, adminToken, {
      firstName: 'Linked',
      lastName: stamp,
      displayName: `Linked ${stamp}`,
      companyEntityId: companyId,
    })
    dealId = await createDealFixture(request, adminToken, {
      title: `Deal ${stamp}`,
      companyIds: [companyId],
      personIds: [personId],
    })

    const forbidden = trackApiForbiddenResponses(page)
    await acknowledgeGlobalNotices(page)
    const login = await page.request.post('/api/auth/login', { form: { email, password } })
    expect(login.ok()).toBeTruthy()

    const path = `/backend/customers/companies-v2/${companyId}`
    await page.goto(path)

    await expect(page.getByRole('heading', { name: companyName, exact: true })).toBeVisible()
    await expect(page.getByRole('tab', { name: 'Hierarchy' })).toBeVisible()
    await expect(page.getByRole('tab', { name: 'Addresses' })).toBeVisible()
    await expect(page.getByRole('tab', { name: /^(People|Deals|Changelog|Files)(?:\s|$)/ })).toHaveCount(0)

    await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Delete company', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Edit tags', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: /^(Send message|Compose message|Version history)$/ })).toHaveCount(0)

    await page.getByRole('tab', { name: 'Addresses' }).click()
    await expect(page.getByRole('button', { name: 'Add address', exact: true })).toHaveCount(0)

    expect(forbidden, `Unexpected 403 responses for company viewer: ${forbidden.join(', ')}`).toEqual([])

    await setAuthSessionCookies(page, adminToken, { locale: 'en' })
    await page.goto(path)
    await expect(page.getByRole('heading', { name: companyName, exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Delete company', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Edit tags', exact: true })).toBeVisible()
    await expect(page.getByTestId('detail-tabs-row')).toHaveAttribute('aria-busy', 'false')
    await expect(page.getByRole('tab', { name: 'People' })).toBeVisible()
    await expect(page.getByRole('tab', { name: 'Deals' })).toBeVisible()
    const filesTab = page.getByRole('tab', { name: 'Files' })
    if (!(await filesTab.isVisible())) {
      await page.getByTestId('detail-tabs-more').click()
      await expect(page.getByRole('menuitem', { name: /^Files(?:\s|$)/ })).toBeVisible()
      await page.keyboard.press('Escape')
    } else {
      await expect(filesTab).toBeVisible()
    }
  } finally {
    await deleteEntityIfExists(request, adminToken, '/api/customers/deals', dealId)
    await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
    await deleteEntityIfExists(request, adminToken, '/api/customers/companies', companyId)
    await deleteUserIfExists(request, setupToken, userId)
  }
})

test('person v2 detail page enforces read-only UI with zero 403s for view-only users', async ({ page, request }, testInfo) => {
  test.setTimeout(120_000)
  const [setupToken, adminToken] = await Promise.all([
    withCredentialIsolatedRequest((login) => getAuthToken(login, 'superadmin')),
    withCredentialIsolatedRequest((login) => getAuthToken(login, 'admin')),
  ])
  const organizationId = expectId(getTokenContext(adminToken).organizationId, 'Tenant admin organization')
  const stamp = `pe-v2-${Date.now()}-${testInfo.retry}`
  const email = `viewer-${stamp}@example.org`
  const password = 'Integration-CRM-Viewer-12690!'
  const personName = `QA Person ${stamp}`
  let userId: string | null = null
  let companyId: string | null = null
  let personId: string | null = null

  try {
    userId = await createUserFixture(request, setupToken, { email, password, organizationId, roles: [] })
    await setUserAclVisibility(request, setupToken, {
      userId,
      organizations: [organizationId],
      features: ['customers.people.view'],
    })
    companyId = await createCompanyFixture(request, adminToken, `Company ${stamp}`)
    personId = await createPersonFixture(request, adminToken, {
      firstName: 'QA',
      lastName: stamp,
      displayName: personName,
      companyEntityId: companyId,
      primaryEmail: `person-${stamp}@example.org`,
    })

    const forbidden = trackApiForbiddenResponses(page)
    await acknowledgeGlobalNotices(page)
    const login = await page.request.post('/api/auth/login', { form: { email, password } })
    expect(login.ok()).toBeTruthy()

    const path = `/backend/customers/people-v2/${personId}`
    await page.goto(path)

    await expect(page.getByRole('heading', { name: personName, exact: true })).toBeVisible()
    await expect(page.getByRole('tab', { name: 'Emails' })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('tab', { name: /^(Activities|Deals|Companies|Tasks|Files|Addresses|Change log)(?:\s|$)/ })).toHaveCount(0)

    await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Edit tags', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: /^(Send message|Compose message|Version history)$/ })).toHaveCount(0)
    await expect(page.getByRole('switch')).toHaveCount(0)

    expect(forbidden, `Unexpected 403 responses for person viewer: ${forbidden.join(', ')}`).toEqual([])

    await setAuthSessionCookies(page, adminToken, { locale: 'en' })
    await page.goto(path)
    await expect(page.getByRole('heading', { name: personName, exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Edit tags', exact: true })).toBeVisible()
    await expect(page.getByRole('tab', { name: 'Activities' })).toBeVisible()
    await expect(page.getByRole('tab', { name: 'Companies' })).toBeVisible()
  } finally {
    await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
    await deleteEntityIfExists(request, adminToken, '/api/customers/companies', companyId)
    await deleteUserIfExists(request, setupToken, userId)
  }
})

test('deal detail page enforces read-only UI with zero 403s for view-only users', async ({ page, request }, testInfo) => {
  test.setTimeout(120_000)
  const [setupToken, adminToken] = await Promise.all([
    withCredentialIsolatedRequest((login) => getAuthToken(login, 'superadmin')),
    withCredentialIsolatedRequest((login) => getAuthToken(login, 'admin')),
  ])
  const organizationId = expectId(getTokenContext(adminToken).organizationId, 'Tenant admin organization')
  const stamp = `deal-v3-${Date.now()}-${testInfo.retry}`
  const email = `viewer-${stamp}@example.org`
  const password = 'Integration-CRM-Viewer-12690!'
  const companyName = `Deal Company ${stamp}`
  const personName = `Deal Person ${stamp}`
  const dealTitle = `QA Deal ${stamp}`
  let userId: string | null = null
  let companyId: string | null = null
  let personId: string | null = null
  let dealId: string | null = null

  try {
    userId = await createUserFixture(request, setupToken, { email, password, organizationId, roles: [] })
    await setUserAclVisibility(request, setupToken, {
      userId,
      organizations: [organizationId],
      features: ['customers.deals.view', 'customers.people.view', 'customers.interactions.view'],
    })
    companyId = await createCompanyFixture(request, adminToken, companyName)
    personId = await createPersonFixture(request, adminToken, {
      firstName: 'Deal',
      lastName: stamp,
      displayName: personName,
      companyEntityId: companyId,
    })
    dealId = await createDealFixture(request, adminToken, {
      title: dealTitle,
      companyIds: [companyId],
      personIds: [personId],
    })

    const forbidden = trackApiForbiddenResponses(page)
    await acknowledgeGlobalNotices(page)
    const login = await page.request.post('/api/auth/login', { form: { email, password } })
    expect(login.ok()).toBeTruthy()

    const path = `/backend/customers/deals/${dealId}`
    await page.goto(path)

    await expect(page.getByRole('heading', { name: dealTitle, exact: true })).toBeVisible()
    await expect(page.getByRole('tab', { name: 'Activities' })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('tab', { name: /^(Companies|Notes|Files|Changelog)(?:\s|$)/ })).toHaveCount(0)

    await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: /^(Send message|Compose message|Version history|Mark won|Mark lost|Log activity)$/ })).toHaveCount(0)
    await expect(page.getByRole('link', { name: companyName })).toHaveCount(0)

    await page.getByRole('tab', { name: /^People/ }).click()
    await expect(page.getByText(personName, { exact: true }).first()).toBeVisible()
    await expect(page.getByRole('button', { name: /^(Add person|Link existing person)$/ })).toHaveCount(0)

    expect(forbidden, `Unexpected 403 responses for deal viewer: ${forbidden.join(', ')}`).toEqual([])

    await setAuthSessionCookies(page, adminToken, { locale: 'en' })
    await page.goto(path)
    await expect(page.getByRole('heading', { name: dealTitle, exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeVisible()
    await expect(page.getByRole('tab', { name: 'Notes' })).toBeVisible()
    await expect(page.getByRole('tab', { name: 'Files' })).toBeVisible()
    await page.getByRole('tab', { name: /^Companies/ }).click()
    await expect(page.getByRole('button', { name: /Manage links/i })).toBeVisible()
  } finally {
    await deleteEntityIfExists(request, adminToken, '/api/customers/deals', dealId)
    await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
    await deleteEntityIfExists(request, adminToken, '/api/customers/companies', companyId)
    await deleteUserIfExists(request, setupToken, userId)
  }
})

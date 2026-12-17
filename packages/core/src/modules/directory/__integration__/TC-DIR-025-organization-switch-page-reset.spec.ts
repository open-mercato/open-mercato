import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Page, type Route } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['auth', 'directory', 'customers'] }

const PEOPLE_API = '/api/customers/people'

type Organization = { id: string; name: string }
type Person = { id: string; organizationId: string; displayName: string }

async function createPersonIn(
  request: APIRequestContext,
  token: string,
  organization: Organization,
  displayName: string,
): Promise<Person> {
  const [firstName, ...rest] = displayName.split(' ')
  const response = await apiRequestWithSelectedOrg(request, 'POST', PEOPLE_API, {
    token,
    selectedOrgId: organization.id,
    data: { firstName, lastName: rest.join(' ') || 'Person', displayName },
  })
  const body = await readJsonSafe<{ id?: string; entityId?: string; personId?: string }>(response)
  expect(response.ok(), `create ${displayName}: ${response.status()} ${JSON.stringify(body)}`).toBeTruthy()
  const id = body?.id ?? body?.entityId ?? body?.personId
  expect(id, `create ${displayName} returns an id`).toBeTruthy()
  return { id: id as string, organizationId: organization.id, displayName }
}

async function personExists(request: APIRequestContext, token: string, person: Person): Promise<boolean> {
  const response = await apiRequestWithSelectedOrg(request, 'GET', `${PEOPLE_API}?id=${encodeURIComponent(person.id)}`, {
    token,
    selectedOrgId: person.organizationId,
  })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ items?: Array<{ id?: string }> }>(response)
  return (body?.items ?? []).some((item) => item.id === person.id)
}

async function deletePersonQuietly(request: APIRequestContext, token: string, person: Person): Promise<void> {
  await apiRequestWithSelectedOrg(request, 'DELETE', `${PEOPLE_API}?id=${encodeURIComponent(person.id)}`, {
    token,
    selectedOrgId: person.organizationId,
  }).catch(() => undefined)
}

async function openIn(page: Page, tenantId: string, organization: Organization, path: string): Promise<void> {
  const url = process.env.BASE_URL || 'http://localhost:3000'
  await page.context().addCookies([
    { name: 'om_selected_tenant', value: tenantId, url, sameSite: 'Lax' },
    { name: 'om_selected_org', value: organization.id, url, sameSite: 'Lax' },
  ])
  await page.goto(path, { waitUntil: 'domcontentloaded' })
  await expect(switcherFor(page, organization)).toBeVisible({ timeout: 30_000 })
}

function switcherFor(page: Page, organization: Organization) {
  return page.getByRole('button', { name: `Organization: ${organization.name}`, exact: true })
}

async function pickOrganization(page: Page, organization: Organization): Promise<void> {
  await page.getByRole('button', { name: /^Organization:/ }).first().click()
  await page.getByRole('button', { name: organization.name, exact: true }).click()
}

async function selectedOrganizationCookie(page: Page): Promise<string | undefined> {
  const cookies = await page.context().cookies()
  return cookies.find((cookie) => cookie.name === 'om_selected_org')?.value
}

async function markDocument(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { __tcDir025?: string }).__tcDir025 = 'same-document'
  })
}

async function expectSameDocument(page: Page): Promise<void> {
  const marker = await page.evaluate(() => (window as unknown as { __tcDir025?: string }).__tcDir025 ?? null)
  expect(marker, 'the organization switch must not reload the whole document').toBe('same-document')
}

test.describe('TC-DIR-025: organization switch resets backend page state', () => {
  test.describe.configure({ mode: 'serial' })

  let superToken = ''
  let tenantId = ''
  const stamp = randomUUID().slice(0, 8)
  const first: Organization = { id: '', name: `QA TC-DIR-025 First ${stamp}` }
  const second: Organization = { id: '', name: `QA TC-DIR-025 Second ${stamp}` }
  const people: Person[] = []

  test.beforeAll(async ({ request }) => {
    superToken = await getAuthToken(request, 'superadmin')
    tenantId = getTokenContext(await getAuthToken(request, 'admin')).tenantId as string
    first.id = await createOrganizationFixture(request, superToken, { tenantId, name: first.name })
    second.id = await createOrganizationFixture(request, superToken, { tenantId, name: second.name })
  })

  test.afterAll(async ({ request }) => {
    for (const person of people) await deletePersonQuietly(request, superToken, person)
    await deleteOrganizationIfExists(request, superToken, first.id || null)
    await deleteOrganizationIfExists(request, superToken, second.id || null)
  })

  test('a list page shows the new organization records without a document reload', async ({ page, request }) => {
    const alpha = await createPersonIn(request, superToken, first, `Alpha Dir025${stamp}`)
    const beta = await createPersonIn(request, superToken, second, `Beta Dir025${stamp}`)
    people.push(alpha, beta)

    await login(page, 'superadmin')
    await openIn(page, tenantId, first, '/backend/customers/people')
    await expect(page.getByRole('link', { name: alpha.displayName, exact: true })).toBeVisible({ timeout: 30_000 })
    await expect(page.getByRole('link', { name: beta.displayName, exact: true })).toHaveCount(0)
    await markDocument(page)

    await pickOrganization(page, second)
    await expect(switcherFor(page, second)).toBeVisible()
    expect(await selectedOrganizationCookie(page)).toBe(second.id)
    await expect(page.getByRole('link', { name: beta.displayName, exact: true })).toBeVisible({ timeout: 30_000 })
    await expect(page.getByRole('link', { name: alpha.displayName, exact: true })).toHaveCount(0)
    await expectSameDocument(page)
  })

  test('a form with unsaved changes asks before switching and keeps the edits on "Keep editing"', async ({ page }) => {
    await login(page, 'superadmin')
    await openIn(page, tenantId, first, '/backend/customers/people/create')
    const firstNameInput = page.locator('form').getByRole('textbox').first()
    const draft = `Draft Dir025${stamp}`
    await firstNameInput.fill(draft)
    await markDocument(page)

    await pickOrganization(page, second)
    const prompt = page.getByRole('alertdialog')
    await expect(prompt).toContainText('Discard unsaved changes?')
    await expect(prompt).toContainText('Your edits will be lost if you switch the organization now.')
    await prompt.getByRole('button', { name: 'Keep editing', exact: true }).click()
    await expect(prompt).toHaveCount(0)
    await expect(switcherFor(page, first)).toBeVisible()
    expect(await selectedOrganizationCookie(page)).toBe(first.id)
    await expect(firstNameInput).toHaveValue(draft)

    await pickOrganization(page, second)
    await expect(prompt).toContainText('Discard unsaved changes?')
    await prompt.getByRole('button', { name: 'Discard and switch', exact: true }).click()
    await expect(switcherFor(page, second)).toBeVisible({ timeout: 30_000 })
    expect(await selectedOrganizationCookie(page)).toBe(second.id)
    await expect(page.locator('form').getByRole('textbox').first()).toHaveValue('')
    await expectSameDocument(page)
  })

  test('switching during a bulk delete asks, stops before the next record and switches', async ({ page, request }) => {
    const prefix = `Bulk Dir025${stamp}`
    const bulkPeople: Person[] = []
    for (const suffix of ['One', 'Two', 'Three']) {
      bulkPeople.push(await createPersonIn(request, superToken, first, `${prefix} ${suffix}`))
    }
    people.push(...bulkPeople)

    const deleteRequests: string[] = []
    let releaseHeld: () => void = () => {}
    const held = new Promise<void>((resolve) => { releaseHeld = resolve })
    let markFetched: () => void = () => {}
    const fetched = new Promise<void>((resolve) => { markFetched = resolve })
    const isPeopleApi = (url: URL) => url.pathname === PEOPLE_API
    await page.route(isPeopleApi, async (route: Route) => {
      const sent = route.request()
      if (sent.method() !== 'DELETE') return route.fallback()
      deleteRequests.push(new URL(sent.url()).searchParams.get('id') ?? '')
      const response = await route.fetch()
      const body = await response.text()
      if (deleteRequests.length === 1) {
        markFetched()
        await held
      }
      await route.fulfill({ response, body }).catch(() => undefined)
    })

    try {
      await login(page, 'superadmin')
      await openIn(page, tenantId, first, '/backend/customers/people')
      const searchInput = page.getByPlaceholder(/Search by name/i)
      await searchInput.fill(prefix)
      for (const person of bulkPeople) {
        await expect(page.getByRole('link', { name: person.displayName, exact: true })).toBeVisible({ timeout: 30_000 })
      }
      for (const person of bulkPeople) {
        await page.getByRole('checkbox', { name: `Select: ${person.displayName}`, exact: true }).check()
      }
      await page.getByRole('button', { name: /Delete selected/i }).click()
      const confirmDelete = page.getByRole('alertdialog')
      await expect(confirmDelete).toContainText('Delete 3 people?')
      await confirmDelete.getByRole('button', { name: /Delete|Confirm/i }).click()
      await expect(confirmDelete).toHaveCount(0)
      await fetched

      await pickOrganization(page, second)
      const prompt = page.getByRole('alertdialog')
      await expect(prompt).toContainText('Stop deleting and switch organization?')
      await expect(prompt).toContainText('Records already deleted stay deleted. The remaining ones will not be deleted.')
      await expect(prompt.getByRole('button', { name: 'Keep deleting', exact: true })).toBeVisible()
      await prompt.getByRole('button', { name: 'Stop and switch', exact: true }).click()
      await expect(switcherFor(page, second)).toBeVisible({ timeout: 30_000 })
      expect(await selectedOrganizationCookie(page)).toBe(second.id)

      releaseHeld()
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 1000))))
      expect(deleteRequests, 'the loop stops before the next record').toHaveLength(1)

      const remaining: Person[] = []
      for (const person of bulkPeople) {
        if (await personExists(request, superToken, person)) remaining.push(person)
      }
      expect(remaining.map((person) => person.id)).not.toContain(deleteRequests[0])
      expect(remaining, 'records not reached before the stop stay in place').toHaveLength(2)
    } finally {
      releaseHeld()
      await page.unroute(isPeopleApi).catch(() => undefined)
    }
  })
})

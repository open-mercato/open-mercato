import { randomBytes } from 'node:crypto'
import { expect, test as base, type Page } from '@playwright/test'
import { z } from 'zod'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createCompanyFixture,
  createDealFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { createInteractionFixture } from '@open-mercato/core/helpers/integration/interactionFixtures'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { fillControlledInput, waitForApiMutation } from '@open-mercato/core/helpers/integration/ui'

export const integrationMeta = { dependsOnModules: ['customers', 'auth', 'perspectives'] }

const parents = ['people', 'companies', 'deals'] as const
type Parent = typeof parents[number]
type Contact = { id: string; name: string; marker: string; callTitle: string; detailPath: string }
const completedAt = '2023-02-13T12:00:00.000Z'
const dateFormat = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' })
const completePath = '/api/customers/interactions/complete'

const test = base.extend<{
  adminToken: string
  adminPage: Page
  contact: (parent: Parent, status?: 'done' | 'planned') => Promise<Contact>
}>({
  adminToken: async ({ request }, provideFixture) => {
    await provideFixture(await getAuthToken(request, 'admin'))
  },
  adminPage: async ({ page, baseURL, adminToken }, provideFixture) => {
    await setAuthSessionCookies(page, adminToken, { baseUrl: baseURL, locale: 'en' })
    await provideFixture(page)
  },
  contact: async ({ request, adminToken: token }, provideFixture) => {
    const records: Array<{ path: string; id: string }> = []
    function track(collection: Parent | 'interactions', id: string) {
      records.push({ path: `/api/customers/${collection}`, id })
      return id
    }

    try {
      await provideFixture(async (parent, status = 'done') => {
        const marker = randomBytes(6).toString('hex')
        const name = `Recency ${marker}`
        const callTitle = `Discuss renewal ${marker}`
        const entityId = parent === 'people'
          ? track('people', await createPersonFixture(request, token, {
              firstName: 'Recency', lastName: marker, displayName: name,
            }))
          : track('companies', await createCompanyFixture(request, token, parent === 'deals' ? `Client ${marker}` : name))
        const dealId = parent === 'deals'
          ? track('deals', await createDealFixture(request, token, { title: name, companyIds: [entityId] }))
          : undefined
        track('interactions', await createInteractionFixture(request, token, {
          entityId,
          dealId,
          title: callTitle,
          interactionType: 'call',
          status,
          occurredAt: status === 'done' ? completedAt : null,
          scheduledAt: status === 'planned' ? new Date(Date.now() - 3_600_000).toISOString() : undefined,
        }))
        const id = dealId ?? entityId
        const detailRoute = parent === 'deals' ? parent : `${parent}-v2`
        return { id, name, marker, callTitle, detailPath: `/backend/customers/${detailRoute}/${id}` }
      })
    } finally {
      for (const { path, id } of records.reverse()) await deleteEntityIfExists(request, token, path, id)
    }
  },
})

test.use({ locale: 'en-US', timezoneId: 'UTC' })

function lastContacted(page: Page) {
  return page.getByRole('term').filter({ hasText: /^Last contacted$/ }).locator('..').getByRole('definition')
}

for (const parent of parents) {
  test.describe(`TC-CRM-7700 last contacted on ${parent}`, () => {
    test('shows the localized date and explains which contacts count', async ({ adminPage: page, contact }) => {
      const record = await contact(parent)
      await page.goto(record.detailPath)
      await expect(lastContacted(page)).toHaveText(dateFormat.format(new Date(completedAt)))
      await page.getByRole('term').getByRole('button', { name: /What is this\?: Last contacted/ }).click()
      await expect(page.getByText('Latest completed call, email or meeting you can see')).toBeVisible()
    })

    test('shows a dash when the only call is still planned', async ({ adminPage: page, contact }) => {
      const record = await contact(parent, 'planned')
      await page.goto(record.detailPath)
      await expect(lastContacted(page)).toHaveText('—')
    })

    test('omits the fact for a viewer without interaction access', async ({ page, request, contact }) => {
      const record = await contact(parent)
      const viewer = await createMinimalRoleUser(request, {
        label: `recency-${parent}-viewer`,
        features: [`customers.${parent}.view`],
      })
      try {
        await viewer.openSession(page, { locale: 'en' })
        await page.goto(record.detailPath)
        await expect(page.getByRole('heading', { name: record.name, exact: true })).toBeVisible()
        await expect(page.getByText('Last contacted', { exact: true })).toHaveCount(0)
        await expect(page.getByRole('button', { name: /Last contacted/ })).toHaveCount(0)
      } finally {
        await viewer.cleanup()
      }
    })

    test('enables the hidden date column in the Views sidebar', async ({ page, request, contact }) => {
      const record = await contact(parent)
      const viewer = await createMinimalRoleUser(request, {
        label: `recency-${parent}-list`,
        features: ['customers.*', 'perspectives.use'],
      })
      try {
        await viewer.openSession(page, { locale: 'en' })
        await page.goto(`/backend/customers/${parent}?search=${record.marker}`)
        const row = page.getByRole('row').filter({ hasText: record.name })
        const column = page.getByRole('columnheader', { name: /^Last contacted\b/ })
        await expect(row).toBeVisible()
        await expect(column).toHaveCount(0)
        await page.getByTestId('data-table-open-views-sidebar').click()
        await page.getByPlaceholder('Search columns...').fill('Last contacted')
        const toggle = page.getByText('Last contacted', { exact: true }).locator('..').getByRole('switch')
        await expect(toggle).not.toBeChecked()
        await toggle.click()
        await page.getByRole('button', { name: 'Close', exact: true }).filter({ hasText: 'Views' }).click()
        await expect(column).toBeVisible()
        await expect(column.getByRole('button')).toHaveCount(0)
        await expect(row.getByRole('cell', { name: dateFormat.format(new Date(completedAt)), exact: true })).toBeVisible()
      } finally {
        await viewer.cleanup()
      }
    })
  })
}

async function enterDealDraft(page: Page, name: string) {
  const field = page.getByRole('textbox', { name: /^Title\s*\*?$/ })
  const expand = page.getByRole('button', { name: 'Expand form panel', exact: true })
  const details = page.getByRole('button', { name: /^Deal details\b/, expanded: false })
  await expect(field.or(expand).or(details).first()).toBeVisible()
  if (await expand.isVisible()) await expand.click()
  await expect(field.or(details).first()).toBeVisible()
  if (await details.isVisible()) await details.click()
  await expect(field).toHaveValue(name)
  await fillControlledInput(field, `${name} draft`)
  return field
}

for (const source of ['planned activities', 'history'] as const) {
  const retry = source === 'history'
  test(`TC-CRM-7700 completing a call from ${source} refreshes the deal${retry ? ' after retry' : ''} and keeps the unsaved title`, async ({ adminPage: page, contact }) => {
    const record = await contact('deals', 'planned')
    await page.goto(`${record.detailPath}?tab=activities`)
    const fact = lastContacted(page)
    await expect(fact).toHaveText('—')
    const title = await enterDealDraft(page, record.name)
    const panel = retry
      ? page.getByRole('heading', { name: /^Interaction history/ }).locator('../..')
      : page.getByText(/^Planned activities/).locator('../..')
    const call = panel.getByRole('button').filter({ hasText: record.callTitle })
    const markDone = call.getByRole('button', { name: 'Mark done', exact: true })
    await expect(markDone).toBeVisible()

    let completions = 0
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === completePath) completions += 1
    })
    if (retry) {
      await page.route(
        (url) => url.pathname === `/api/customers/deals/${record.id}` && url.searchParams.get('view') === 'lite',
        (route) => route.fulfill({ status: 500, json: { error: 'Refresh failed' } }),
        { times: 1 },
      )
    }

    const completion = await waitForApiMutation(page, completePath, () => markDone.click())
    expect(completion.ok()).toBe(true)
    const { occurredAt } = z.object({ occurredAt: z.string().datetime() }).parse(completion.request().postDataJSON())
    if (retry) {
      await expect(fact).toContainText("Couldn't refresh")
      await fact.getByRole('button', { name: 'Retry' }).click()
    }
    await expect(fact).toHaveText(dateFormat.format(new Date(occurredAt)))
    await expect(title).toHaveValue(`${record.name} draft`)
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeEnabled()
    expect(completions).toBe(1)
  })
}

import { randomUUID } from 'node:crypto'
import { expect, test, type Request } from '@playwright/test'
import {
  createCompanyFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { authenticateCrm } from './helpers/umesFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'directory', 'entities', 'query_index'] }

const tables = [
  { path: 'people', profile: 'customers:customer_person_profile' },
  { path: 'companies', profile: 'customers:customer_company_profile' },
] as const

test.use({ locale: 'en-US' })

test.describe('TC-CRM-11926: list custom-field definition requests', () => {
  for (const table of tables) {
    test(`${table.path} shares the same definition read on entry and sort`, async ({ page, request }) => {
      const token = await authenticateCrm(page, request)
      const marker = `CrmFields${randomUUID().replaceAll('-', '')}`
      const api = `/api/customers/${table.path}`
      const id = table.path === 'people'
        ? await createPersonFixture(request, token, { displayName: marker, firstName: marker, lastName: 'QA' })
        : await createCompanyFixture(request, token, marker)
      const sameDefinitionKey = (outgoing: Request) => {
        if (outgoing.method() !== 'GET') return false
        const url = new URL(outgoing.url())
        const ids = url.searchParams.getAll('entityId')
        return url.pathname === '/api/entities/definitions'
          && !url.searchParams.has('fieldset')
          && ids.length === 2
          && ids.includes('customers:customer_entity')
          && ids.includes(table.profile)
      }
      const calls: string[] = []
      const capture = (outgoing: Request) => {
        if (sameDefinitionKey(outgoing)) calls.push(outgoing.url())
      }
      page.on('request', capture)

      try {
        const definitionsLoaded = page.waitForResponse((response) => sameDefinitionKey(response.request()) && response.ok())
        await page.goto(`/backend/customers/${table.path}?search=${encodeURIComponent(marker)}`)
        await (await definitionsLoaded).finished()
        const row = page.getByRole('row').filter({ hasText: marker })
        await expect(row).toBeVisible()

        const sorted = page.waitForResponse((response) => {
          const url = new URL(response.url())
          return url.pathname === api && url.searchParams.get('sortField') === 'createdAt' && response.ok()
        })
        const created = page.getByRole('button', { name: 'Created', exact: true })
        await created.scrollIntoViewIfNeeded()
        await created.click()
        await (await sorted).finished()
        await expect(row).toBeVisible()
        expect(calls).toHaveLength(1)
      } finally {
        page.off('request', capture)
        await deleteEntityIfExists(request, token, api, id)
      }
    })
  }
})

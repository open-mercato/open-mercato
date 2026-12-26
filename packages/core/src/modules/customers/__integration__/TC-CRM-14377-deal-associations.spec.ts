import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import {
  createCompanyFixture, createDealFixture, createPersonFixture, deleteEntityIfExists, readJsonSafe,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

export const integrationMeta = { dependsOnModules: ['customers', 'auth', 'directory'] }

const deals = '/api/customers/deals'
const companies = '/api/customers/companies'
const people = '/api/customers/people'

async function readDealLinks(request: APIRequestContext, token: string, id: string) {
  const response = await apiRequest(request, 'GET', `${deals}/${id}`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{
    deal: { updatedAt: string; valueAmount: string | null; valueCurrency: string | null }
    linkedPersonIds: string[]
    linkedCompanyIds: string[]
  }>(response)
  expect(body?.deal.updatedAt).toBeTruthy()
  return body!
}

test('TC-CRM-14377: a single association edit preserves other links and rejects stale versions', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const stamp = randomUUID()
  const records: [string, string][] = []
  try {
    const company = await createCompanyFixture(request, token, `Company ${stamp}`)
    records.push([companies, company])
    const person = await createPersonFixture(request, token, {
      firstName: 'Ada', lastName: 'Buyer', displayName: `Ada Buyer ${stamp}`,
    })
    records.push([people, person])
    const other = await createCompanyFixture(request, token, `Another ${stamp}`)
    records.push([companies, other])
    const id = await createDealFixture(request, token, {
      title: `Association test ${stamp}`, companyIds: [company], personIds: [person],
    })
    records.push([deals, id])

    const read = () => readDealLinks(request, token, id)
    const change = (version: string, action: 'link' | 'unlink') => apiRequest(request, 'PUT', deals, {
      token,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: version },
      data: { id, linkChange: { kind: 'company', entityId: other, action } },
    })
    const before = await read()
    expect((await change(before.deal.updatedAt, 'link')).status()).toBe(200)
    const linked = await read()
    expect(linked.linkedPersonIds).toEqual([person])
    expect(linked.linkedCompanyIds).toHaveLength(2)
    expect(linked.linkedCompanyIds).toEqual(expect.arrayContaining([company, other]))
    expect(linked.deal.updatedAt).not.toBe(before.deal.updatedAt)
    expect((await change(before.deal.updatedAt, 'unlink')).status()).toBe(409)
    expect((await change(linked.deal.updatedAt, 'unlink')).status()).toBe(200)
    expect(await read()).toMatchObject({ linkedPersonIds: [person], linkedCompanyIds: [company] })
  } finally {
    for (const [path, id] of records.reverse()) await deleteEntityIfExists(request, token, path, id)
  }
})

test('TC-CRM-14377: denied customer and cross-organization link changes preserve the deal version and links', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const stamp = randomUUID()
  const records: [string, string][] = []
  try {
    const company = await createCompanyFixture(request, token, `Restricted company ${stamp}`)
    records.push([companies, company])
    const person = await createPersonFixture(request, token, {
      firstName: 'Local', lastName: 'Buyer', displayName: `Local Buyer ${stamp}`,
    })
    records.push([people, person])
    const id = await createDealFixture(request, token, { title: `Scoped deal ${stamp}`, companyIds: [company] })
    records.push([deals, id])

    await withCredentialIsolatedRequest(async (isolated) => {
      const superadmin = await getAuthToken(isolated, 'superadmin')
      const editor = await createMinimalRoleUser(isolated, {
        label: 'crm-deal-links',
        features: ['customers.deals.view', 'customers.deals.manage', 'customers.people.view'],
        organizations: 'home+other',
      })
      let foreignPerson: string | null = null
      try {
        const selectedOrgId = expectId(editor.otherOrgId, 'Second organization')
        const created = await apiRequestWithSelectedOrg(isolated, 'POST', people, {
          token: superadmin, selectedOrgId,
          data: { firstName: 'Other', lastName: 'Buyer', displayName: `Other Buyer ${stamp}` },
        })
        expect(created.status()).toBe(201)
        foreignPerson = expectId((await readJsonSafe<{ id: string }>(created))?.id, 'Person in the second organization')
        const accessible = await apiRequest(isolated, 'GET', `${people}/${foreignPerson}`, {
          token: editor.token, headers: editor.selectedOrgHeaders,
        })
        expect(accessible.status()).toBe(200)
        const before = await readDealLinks(request, token, id)
        const change = (kind: 'person' | 'company', entityId: string, action: 'link' | 'unlink') =>
          apiRequest(isolated, 'PUT', deals, {
            token: editor.token,
            headers: { Cookie: `om_selected_org=${editor.homeOrgId}`, [OPTIMISTIC_LOCK_HEADER_NAME]: before.deal.updatedAt },
            data: { id, linkChange: { kind, entityId, action } },
          })
        const unchanged = { deal: { updatedAt: before.deal.updatedAt }, linkedCompanyIds: [company], linkedPersonIds: [] }
        expect((await change('company', company, 'unlink')).status()).toBe(404)
        expect(await readDealLinks(request, token, id)).toMatchObject(unchanged)
        expect((await change('person', foreignPerson, 'link')).status()).toBe(404)
        expect(await readDealLinks(request, token, id)).toMatchObject(unchanged)
        expect((await change('person', person, 'link')).status()).toBe(200)
        expect(await readDealLinks(request, token, id)).toMatchObject({ linkedCompanyIds: [company], linkedPersonIds: [person] })
      } finally {
        if (foreignPerson && editor.otherOrgId) {
          await apiRequestWithSelectedOrg(isolated, 'DELETE', `${people}?id=${foreignPerson}`, {
            token: superadmin, selectedOrgId: editor.otherOrgId,
          })
        }
        await editor.cleanup()
      }
    })
  } finally {
    for (const [path, id] of records.reverse()) await deleteEntityIfExists(request, token, path, id)
  }
})

test('TC-CRM-14377: clearing a manual amount preserves its currency and deal links after reload', async ({ request, page }) => {
  test.slow()
  const token = await getAuthToken(request, 'admin')
  const companyId = await createCompanyFixture(request, token, `Clear amount ${randomUUID()}`)
  let dealId: string | undefined
  try {
    dealId = await createDealFixture(request, token, {
      title: `Clear amount ${randomUUID()}`, valueAmount: '1450.65', valueCurrency: 'PLN', companyIds: [companyId],
    })
    await setAuthSessionCookies(page, token, { locale: 'pl' })
    const openAmount = async () => {
      const field = page.getByRole('textbox', { name: 'Wartość szansy', exact: true })
      const expand = page.getByRole('button', { name: 'Rozwiń panel formularza' })
      await expect(field.or(expand).first()).toBeVisible({ timeout: 30_000 })
      if (await expand.isVisible()) await expand.click()
      return field
    }
    await page.goto(`/backend/customers/deals/${dealId}`)
    const amount = await openAmount()
    await expect(amount).toHaveValue('1450,65')
    await amount.clear()
    await amount.blur()
    const saved = page.waitForResponse((response) =>
      response.request().method() === 'PUT' && new URL(response.url()).pathname === deals,
    )
    await page.getByRole('button', { name: 'Zapisz', exact: true }).click()
    expect((await saved).status()).toBe(200)
    const result = await readDealLinks(request, token, dealId)
    expect(result.deal).toMatchObject({ valueAmount: null, valueCurrency: 'PLN' })
    expect(result.linkedCompanyIds).toEqual([companyId])
    await page.reload()
    await expect(await openAmount()).toHaveValue('')
  } finally {
    if (dealId) await deleteEntityIfExists(request, token, deals, dealId)
    await deleteEntityIfExists(request, token, companies, companyId)
  }
})

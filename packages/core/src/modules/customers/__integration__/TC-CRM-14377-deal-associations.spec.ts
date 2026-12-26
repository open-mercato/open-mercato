import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createCompanyFixture, createDealFixture, createPersonFixture, deleteEntityIfExists, readJsonSafe,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

export const integrationMeta = { dependsOnModules: ['customers'] }

const deals = '/api/customers/deals'
const companies = '/api/customers/companies'
const people = '/api/customers/people'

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

    const read = async () => {
      const response = await apiRequest(request, 'GET', `${deals}/${id}`, { token })
      expect(response.status()).toBe(200)
      const body = await readJsonSafe<{
        deal: { updatedAt: string }
        linkedPersonIds: string[]
        linkedCompanyIds: string[]
      }>(response)
      expect(body?.deal.updatedAt).toBeTruthy()
      return body!
    }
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

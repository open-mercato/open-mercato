import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  createCompanyFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'directory'] }

const PEOPLE = '/api/customers/people'
const COMPANIES = '/api/customers/companies'

type ListResponse = { items?: Array<{ id?: string }>; total?: number }

async function searchList(
  request: APIRequestContext,
  token: string,
  path: string,
  search: string,
  selectedOrganizationId: string,
) {
  const tenantId = getTokenContext(token).tenantId
  const response = await apiRequest(request, 'GET', `${path}?search=${encodeURIComponent(search)}`, {
    token,
    headers: { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${selectedOrganizationId}` },
  })
  expect(response.status(), `GET ${path} search should return 200`).toBe(200)
  const body = (await readJsonSafe<ListResponse>(response)) ?? {}
  return { ids: (body.items ?? []).map((item) => item.id), total: body.total }
}

async function expectSearchToFind(
  request: APIRequestContext,
  token: string,
  path: string,
  search: string,
  selectedOrganizationId: string,
  expectedId: string,
) {
  await expect
    .poll(async () => (await searchList(request, token, path, search, selectedOrganizationId)).ids, { timeout: 30_000 })
    .toEqual([expectedId])
}

test.describe('TC-CRM-11369: People and Companies list search with no match', () => {
  test('returns an empty list and keeps finding matching records', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const { organizationId } = getTokenContext(token)
    const marker = `crm11369${Date.now()}`
    let personId: string | null = null
    let companyId: string | null = null

    try {
      personId = await createPersonFixture(request, token, {
        firstName: 'Nomatch',
        lastName: marker,
        displayName: `Person ${marker}`,
      })
      companyId = await createCompanyFixture(request, token, `Company ${marker}`)

      await expectSearchToFind(request, token, PEOPLE, marker, organizationId, personId)
      await expectSearchToFind(request, token, COMPANIES, marker, organizationId, companyId)

      for (const path of [PEOPLE, COMPANIES]) {
        const result = await searchList(request, token, path, `zzqx${marker.split('').reverse().join('')}`, organizationId)
        expect(result).toEqual({ ids: [], total: 0 })
      }
    } finally {
      await deleteEntityIfExists(request, token, PEOPLE, personId)
      await deleteEntityIfExists(request, token, COMPANIES, companyId)
    }
  })

  test('finds a descendant organization record when the selected parent has no match', async ({ request }) => {
    const superToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    const marker = `crm11369child${Date.now()}`
    let parentId: string | null = null
    let childId: string | null = null
    let personId: string | null = null

    const scopedTo = (selectedOrganizationId: string) => ({
      Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${selectedOrganizationId}`,
    })

    try {
      parentId = await createOrganizationFixture(request, superToken, { tenantId, name: `Parent ${marker}` })
      childId = await createOrganizationFixture(request, superToken, { tenantId, name: `Child ${marker}`, parentId })

      const created = await apiRequest(request, 'POST', PEOPLE, {
        token: superToken,
        headers: scopedTo(childId),
        data: { firstName: 'Descendant', lastName: marker, displayName: `Descendant ${marker}`, organizationId: childId },
      })
      expect(created.status(), 'POST people in the child organization should return 201').toBe(201)
      personId = (await readJsonSafe<{ id?: string }>(created))?.id ?? null
      expect(personId, 'person creation should return an id').toBeTruthy()

      await expectSearchToFind(request, superToken, PEOPLE, marker, childId, personId as string)
      await expectSearchToFind(request, superToken, PEOPLE, marker, parentId, personId as string)

      const missing = await searchList(request, superToken, PEOPLE, `zzqx${marker.split('').reverse().join('')}`, parentId)
      expect(missing).toEqual({ ids: [], total: 0 })
    } finally {
      if (personId && childId) {
        await apiRequest(request, 'DELETE', `${PEOPLE}?id=${encodeURIComponent(personId)}`, {
          token: superToken,
          headers: scopedTo(childId),
        }).catch(() => undefined)
      }
      await deleteOrganizationIfExists(request, superToken, childId)
      await deleteOrganizationIfExists(request, superToken, parentId)
    }
  })
})

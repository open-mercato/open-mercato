import { expect, type APIRequestContext } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

const companiesPath = '/api/customers/companies'
const dictionaryPath = '/api/customers/dictionaries/company_relationship_types'

type Company = {
  id: string
  displayName: string
  relationshipType: string[]
  updatedAt: string
  tenantId: string
  organizationId: string
}

export function relationshipTypeFixtures(request: APIRequestContext, token: string, scope = getTokenContext(token)) {
  const headers = { Cookie: `om_selected_tenant=${scope.tenantId}; om_selected_org=${scope.organizationId}` }
  const companyIds = new Set<string>()
  const optionIds = new Set<string>()

  return {
    trackCompany(id: string) { companyIds.add(id) },
    trackOption(id: string) { optionIds.add(id) },

    async createOption(value: string, label = value) {
      const response = await apiRequest(request, 'POST', dictionaryPath, {
        token, headers, data: { value, label }, retryTransport: false,
      })
      expect(response.status(), await response.text()).toBe(201)
      const body = await readJsonSafe<{ id: string; value: string; label: string }>(response)
      const id = expectId(body?.id, 'Created dictionary entry ID')
      optionIds.add(id)
      expect(body).toMatchObject({ organizationId: scope.organizationId, value, label })
      return { id, value, label, token: value.trim().toLowerCase() }
    },

    async createCompany(displayName: string, relationshipType?: string[]) {
      const response = await apiRequest(request, 'POST', companiesPath, {
        token, headers, data: { tenantId: scope.tenantId, organizationId: scope.organizationId, displayName, relationshipType },
        retryTransport: false,
      })
      expect(response.status(), await response.text()).toBe(201)
      const id = expectId((await readJsonSafe<{ id: string }>(response))?.id, 'Created company ID')
      companyIds.add(id)
      return id
    },

    async company(id: string) {
      const response = await apiRequest(request, 'GET', `${companiesPath}/${id}`, { token, headers })
      expect(response.status(), await response.text()).toBe(200)
      const body = await readJsonSafe<{ company: Company }>(response)
      expect(body?.company).toMatchObject({
        id, tenantId: scope.tenantId, organizationId: scope.organizationId,
        relationshipType: expect.any(Array), updatedAt: expect.any(String),
      })
      return body!.company
    },

    async cleanup() {
      const remove = async (path: string) => {
        const response = await apiRequest(request, 'DELETE', path, { token, headers })
        expect.soft([200, 404], `Clean up ${path}: ${response.status()}`).toContain(response.status())
      }
      for (const id of [...companyIds].reverse()) await remove(`${companiesPath}?id=${id}`)
      const entries = [...optionIds]
      for (let start = 0; start < entries.length; start += 4) {
        await Promise.all(entries.slice(start, start + 4).map((id) => remove(`${dictionaryPath}/${id}`)))
      }
    },
  }
}

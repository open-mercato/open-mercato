import { expect, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const COMPANIES_PATH = '/api/customers/companies'
export const LINK_TYPES_PATH = '/api/customers/company-link-types'
export const LINKS_PATH = '/api/customers/company-links'

export type LinkTypeInput = {
  name: string
  dependencyType: 'parent_child' | 'equal'
  parentLabel?: string | null
  childLabel?: string | null
}

export type CompanyLinkView = {
  items: Array<{
    id: string
    updatedAt: string
    role: 'parent' | 'child' | 'peer'
    label: string
    linkType: { id: string; name: string; dependencyType: string }
    relatedCompany: { id: string; displayName: string }
  }>
  total: number
  page: number
  pageSize: number
  totalPages: number
}

export type ErrorBody = { error?: string; code?: string; count?: number }

export async function createCompany(request: APIRequestContext, token: string, displayName: string): Promise<string> {
  const response = await apiRequest(request, 'POST', COMPANIES_PATH, { token, data: { displayName } })
  expect(response.status(), `create ${displayName}`).toBe(201)
  return expectId((await readJsonSafe<{ id?: string }>(response))?.id, `${displayName} id`)
}

export async function createLinkType(request: APIRequestContext, token: string, input: LinkTypeInput): Promise<string> {
  const response = await apiRequest(request, 'POST', LINK_TYPES_PATH, { token, data: input })
  expect(response.status(), `create link type ${input.name}`).toBe(201)
  return expectId((await readJsonSafe<{ id?: string }>(response))?.id, `${input.name} id`)
}

export async function postLink(
  request: APIRequestContext,
  token: string,
  data: { linkTypeId: string; sourceCompanyId: string; targetCompanyId: string },
): Promise<APIResponse> {
  return apiRequest(request, 'POST', LINKS_PATH, { token, data })
}

export async function createLink(
  request: APIRequestContext,
  token: string,
  data: { linkTypeId: string; sourceCompanyId: string; targetCompanyId: string },
): Promise<string> {
  const response = await postLink(request, token, data)
  expect(response.status(), `create link ${JSON.stringify(data)}`).toBe(201)
  return expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'link id')
}

export async function readLinks(request: APIRequestContext, token: string, companyId: string, query = ''): Promise<CompanyLinkView> {
  const response = await apiRequest(request, 'GET', `${COMPANIES_PATH}/${companyId}/links${query}`, { token })
  expect(response.status(), `links of ${companyId}`).toBe(200)
  return (await readJsonSafe<CompanyLinkView>(response)) as CompanyLinkView
}

export async function readErrorCode(response: APIResponse): Promise<string | undefined> {
  return (await readJsonSafe<ErrorBody>(response))?.code
}

export async function deleteLinks(request: APIRequestContext, token: string, ids: Array<string | null>): Promise<void> {
  for (const id of ids) {
    if (!id) continue
    await apiRequest(request, 'DELETE', LINKS_PATH, { token, data: { id } }).catch(() => undefined)
  }
}

export async function deleteLinksOfCompanies(request: APIRequestContext, token: string, companyIds: Array<string | null>): Promise<void> {
  for (const companyId of companyIds) {
    if (!companyId) continue
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const response = await apiRequest(request, 'GET', `${LINKS_PATH}?companyId=${companyId}&pageSize=100`, { token }).catch(() => null)
      if (!response || response.status() !== 200) break
      const items = (await readJsonSafe<{ items?: Array<{ id?: string }> }>(response))?.items ?? []
      if (!items.length) break
      await deleteLinks(request, token, items.map((item) => item.id ?? null))
    }
  }
}

export async function deleteLinkTypes(request: APIRequestContext, token: string, ids: Array<string | null>): Promise<void> {
  for (const id of ids) {
    if (!id) continue
    await apiRequest(request, 'DELETE', LINK_TYPES_PATH, { token, data: { id } }).catch(() => undefined)
  }
}

export async function deleteCompanies(request: APIRequestContext, token: string, ids: Array<string | null>): Promise<void> {
  for (const id of ids) {
    if (!id) continue
    await apiRequest(request, 'DELETE', COMPANIES_PATH, { token, data: { id } }).catch(() => undefined)
  }
}

export async function cleanupRelationshipFixtures(
  request: APIRequestContext,
  token: string,
  fixtures: { companyIds: Array<string | null>; typeIds: Array<string | null> },
): Promise<void> {
  await deleteLinksOfCompanies(request, token, fixtures.companyIds)
  await deleteLinkTypes(request, token, fixtures.typeIds)
  await deleteCompanies(request, token, fixtures.companyIds)
}

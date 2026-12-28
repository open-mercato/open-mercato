import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createUserFixture } from '@open-mercato/core/helpers/integration/authFixtures'
import { createPersonFixture } from '@open-mercato/core/helpers/integration/crmFixtures'
import { setUserAclInDb } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { customerTestPassword } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'auth', 'directory'] }

async function settleWrites<Result>(writes: Promise<Result>[]) {
  const outcomes = await Promise.allSettled(writes)
  return outcomes.map((outcome) => {
    if (outcome.status === 'rejected') throw outcome.reason
    return outcome.value
  })
}

test('TC-CRM-8989: concurrent callers retain tenant and organization isolation', async ({ request }) => {
  const rootToken = await getAuthToken(request, 'superadmin')
  const marker = `tc8989-${randomUUID()}`
  const tenantIds: string[] = []
  const organizationIds: string[] = []
  const cleanup: { path: string; id: string; tenantId: string; organizationId?: string }[] = []
  const people: { id: string; token: string; tenantId: string; organizationId: string; displayName: string }[] = []
  const create = async (path: string, data: Record<string, unknown>, ids: string[]) => {
    const response = await apiRequest(request, 'POST', path, { token: rootToken, data })
    const body = await readJsonSafe<{ id?: string }>(response)
    if (typeof body?.id === 'string') {
      ids.push(body.id)
      cleanup.push({
        path, id: body.id,
        tenantId: typeof data.tenantId === 'string' ? data.tenantId : body.id,
        ...(path === '/api/directory/organizations' ? { organizationId: body.id } : {}),
      })
    }
    expect(response.status(), await response.text()).toBe(201)
    return expectId(body?.id, `${path} fixture id`)
  }
  try {
    await create('/api/directory/tenants', { name: `${marker}-first` }, tenantIds)
    await create('/api/directory/tenants', { name: `${marker}-second` }, tenantIds)
    for (const [index, tenantId] of [tenantIds[0], tenantIds[0], tenantIds[1]].entries()) {
      const organizationId = await create('/api/directory/organizations', { name: `${marker}-${index}`, tenantId }, organizationIds)
      const email = `${marker}-${index}@example.com`
      const password = customerTestPassword()
      const userId = await createUserFixture(request, rootToken, { email, password, organizationId, roles: [] })
      cleanup.push({ path: '/api/auth/users', id: userId, tenantId, organizationId })
      await setUserAclInDb({
        userId, tenantId, organizations: [organizationId],
        features: ['customers.people.view', 'customers.people.manage', 'customers.companies.view', 'customers.companies.manage'],
      })
      const token = await getAuthToken(request, email, password)
      const displayName = `${marker}-${index}`
      const id = await createPersonFixture(request, token, { firstName: 'Concurrent', lastName: `${index}`, displayName })
      cleanup.push({ path: '/api/customers/people', id, tenantId, organizationId })
      people.push({ id, token, tenantId, organizationId, displayName })
    }
    const ids = people.map((person) => person.id).join(',')
    await Promise.all(people.map(async (actor) => {
      const headers = { Cookie: '' }
      await Promise.all([
        (async () => {
          const response = await apiRequest(request, 'GET', `/api/customers/people?ids=${ids}&pageSize=100`, { token: actor.token, headers })
          expect(response.status()).toBe(200)
          const body = await readJsonSafe<{ items: { id: string }[] }>(response)
          expect(body?.items.map((item) => item.id)).toEqual([actor.id])
        })(),
        ...people.map(async (person) => {
          const response = await apiRequest(request, 'GET', `/api/customers/people/${person.id}`, { token: actor.token, headers })
          if (person.id !== actor.id) {
            expect(response.status(), 'foreign tenant or organization person must be hidden').toBe(404)
            return
          }
          expect(response.status()).toBe(200)
          const body = await readJsonSafe<{ person: Record<string, unknown> }>(response)
          expect(body?.person).toMatchObject({ id: actor.id, displayName: actor.displayName, tenantId: actor.tenantId, organizationId: actor.organizationId })
        }),
      ])
    }))
    const path = '/api/customers/companies'
    const headers = { Cookie: '' }
    const created = await settleWrites(people.map(async ({ token, tenantId, organizationId, displayName }) => {
      const description = `${displayName} description`
      const response = await apiRequest(request, 'POST', path, {
        token, headers, data: { displayName, description },
      })
      const body = await readJsonSafe<{ id: string }>(response)
      const id = expectId(body?.id, 'company id')
      cleanup.push({ path, id, tenantId, organizationId })
      expect(response.status()).toBe(201)
      return { id, token, tenantId, organizationId, displayName, description }
    }))
    type Company = (typeof created)[number]
    const readCompany = async ({ token, id, tenantId, organizationId, description, displayName }: Company) => {
      const response = await apiRequest(request, 'GET', `${path}/${id}`, { token, headers })
      expect(response.status()).toBe(200)
      const body = await readJsonSafe<{ company: { updatedAt: string } }>(response)
      expect(body?.company).toMatchObject({ id, tenantId, organizationId, displayName, description })
      if (!body?.company.updatedAt) throw new Error('[internal] Missing company version')
      return body.company.updatedAt
    }
    const companies = await Promise.all(created.map(async (company) => ({
      ...company, updatedAt: await readCompany(company),
    })))
    const updateCompany = (token: string, { id, updatedAt }: Company & { updatedAt: string }, displayName: string) =>
      apiRequest(request, 'PUT', path, {
        token, data: { id, displayName },
        headers: { ...headers, 'x-om-ext-optimistic-lock-expected-updated-at': updatedAt },
      })
    const foreignCompanies = (actor: Company) => companies.filter((target) => target.id !== actor.id)
    await settleWrites(companies.flatMap((actor) => foreignCompanies(actor).map(async (target) => {
      const response = await updateCompany(actor.token, target, actor.displayName)
      expect([403, 404], 'foreign company write must be denied').toContain(response.status())
    })))
    await settleWrites(companies.map(async (company) => {
      const response = await updateCompany(company.token, company, `${company.displayName} updated`)
      expect(response.status()).toBe(200)
    }))
    const companyIds = companies.map((company) => company.id).join(',')
    await Promise.all(companies.map(async (actor) => {
      await Promise.all([
        readCompany({ ...actor, displayName: `${actor.displayName} updated` }),
        ...foreignCompanies(actor).map(async (target) => {
          const response = await apiRequest(request, 'GET', `${path}/${target.id}`, { token: actor.token, headers })
          expect(response.status(), 'foreign tenant or organization company must be hidden').toBe(404)
        }),
      ])
      const response = await apiRequest(request, 'GET', `${path}?ids=${companyIds}&pageSize=100`, { token: actor.token, headers })
      expect(response.status()).toBe(200)
      const body = await readJsonSafe<{ items: { id: string }[] }>(response)
      expect(body?.items.map((item) => item.id)).toEqual([actor.id])
    }))
  } finally {
    const failures: string[] = []
    for (const record of cleanup.reverse()) {
      try {
        const response = await apiRequest(request, 'DELETE', `${record.path}?id=${record.id}`, {
          token: rootToken,
          data: { id: record.id },
          headers: { Cookie: `om_selected_tenant=${record.tenantId}; om_selected_org=${record.organizationId ?? '__all__'}` },
        })
        if (!response.ok() && response.status() !== 404) failures.push(`${record.path}: ${response.status()}`)
      } catch {
        failures.push(`${record.path}: transport failure`)
      }
    }
    expect(failures, 'all created fixtures should be removed').toEqual([])
  }
})

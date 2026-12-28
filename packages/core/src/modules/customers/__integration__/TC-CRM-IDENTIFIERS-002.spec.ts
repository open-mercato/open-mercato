import { randomUUID } from 'node:crypto'
import { expect, test as base, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture, createRoleFixture, createUserFixture,
  deleteOrganizationIfExists, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteGeneralEntityIfExists, expectId, getTokenContext, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser, createMultiOrgAdmin, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

export const integrationMeta = { dependsOnModules: ['customers', 'auth', 'directory'] }

const identifiersPath = '/api/customers/company-identifiers'
const companiesPath = '/api/customers/companies'
const tenantsPath = '/api/directory/tenants'
const view = 'customers.companies.view'
const manage = 'customers.companies.manage'
const registration = { category: 'registration', type: 'gb_crn', country: 'GB' }

type Actor = { token: string; tenantId: string; organizationId: string }
type Accounts = { wildcard: Actor; viewer: Actor; denied: Actor; manageOnly: Actor; sibling: Actor; foreign: Actor }
type Identifier = { id: string; updatedAt: string }
type Company = { companyEntityId: string; displayName: string }
type CreateCompany = (actor: Actor, value: string) => Promise<{ company: Company; identifier: Identifier }>

async function status(pending: Promise<APIResponse>, expected: number) {
  const response = await pending
  expect(response.status(), await response.text()).toBe(expected)
  return response
}

async function json<T>(pending: Promise<APIResponse>, expected = 200): Promise<T> {
  const body = await readJsonSafe<T>(await status(pending, expected))
  expect(body).not.toBeNull()
  return body!
}

function scopeHeaders(actor: Actor) {
  return { Cookie: `om_selected_tenant=${actor.tenantId}; om_selected_org=${actor.organizationId}` }
}

function identifiers(request: APIRequestContext, actor: Actor) {
  const headers = scopeHeaders(actor)
  const auth = { token: actor.token, headers, retryTransport: false }
  const version = (row: Identifier) => ({ ...headers, [OPTIMISTIC_LOCK_HEADER_NAME]: row.updatedAt })
  return {
    list: (companyEntityId: string) => apiRequest(request, 'GET', `${identifiersPath}?companyEntityId=${companyEntityId}`, auth),
    byId: (id: string, companyEntityId?: string) => apiRequest(request, 'GET',
      `${identifiersPath}?id=${id}${companyEntityId ? `&companyEntityId=${companyEntityId}` : ''}`, auth),
    preview: (value: string, companyEntityId?: string) => apiRequest(request, 'POST', `${identifiersPath}/duplicates`, {
      ...auth, data: { ...registration, value, companyEntityId },
    }),
    create: (companyEntityId: string, value: string) => apiRequest(request, 'POST', identifiersPath, {
      ...auth, data: { ...registration, value, companyEntityId },
    }),
    update: (row: Identifier, value: string) => apiRequest(request, 'PUT', identifiersPath, {
      ...auth, headers: version(row), data: { id: row.id, value },
    }),
    remove: (row: Identifier) => apiRequest(request, 'DELETE', `${identifiersPath}?id=${row.id}`, {
      ...auth, headers: version(row),
    }),
  }
}

const test = base.extend<{ createCompany: CreateCompany }, { accounts: Accounts }>({
  accounts: [async ({}, provide) => {
    await withCredentialIsolatedRequest(async (request) => {
      const root = await withCredentialIsolatedRequest((login) => getAuthToken(login, 'superadmin'))
      const cleanups: Array<() => Promise<void>> = []

      function scoped(actor: ScopedActor): Actor {
        cleanups.push(actor.cleanup)
        const { token, userId, tenantId, homeOrgId, otherOrgId } = actor
        expect(getTokenScope(token)).toEqual({ userId, tenantId, organizationId: homeOrgId })
        return { token, tenantId, organizationId: otherOrgId ?? homeOrgId }
      }

      async function foreignActor(): Promise<Actor> {
        const tenant = await json<{ id: string }>(apiRequest(request, 'POST', tenantsPath, {
          token: root, data: { name: `Identifiers ${randomUUID()}` }, retryTransport: false,
        }), 201)
        const tenantId = expectId(tenant.id, 'Foreign tenant ID')
        cleanups.push(() => deleteGeneralEntityIfExists(request, root, tenantsPath, tenantId))
        const name = `identifiers-${randomUUID()}`
        const organizationId = await createOrganizationFixture(request, root, { tenantId, name })
        cleanups.push(() => deleteOrganizationIfExists(request, root, organizationId))
        const roleId = await createRoleFixture(request, root, { name, tenantId })
        cleanups.push(() => deleteRoleIfExists(request, root, roleId))
        await setRoleAclFeatures(request, root, { roleId, features: [view, manage], organizations: [organizationId] })
        const email = `${name}@example.test`
        const password = `Fixture1!${randomUUID()}`
        const userId = await createUserFixture(request, root, { email, password, organizationId, roles: [roleId] })
        cleanups.push(() => deleteUserIfExists(request, root, userId))
        const token = await withCredentialIsolatedRequest((login) => getAuthToken(login, email, password))
        expect(getTokenScope(token)).toEqual({ userId, tenantId, organizationId })
        return { token, tenantId, organizationId }
      }

      try {
        const foreign = await foreignActor()
        const sibling = scoped(await createMultiOrgAdmin(request, { label: 'identifiers-sibling', features: [view, manage] }))
        const home = getTokenContext(sibling.token)
        expect(sibling.organizationId).not.toBe(home.organizationId)
        expect(foreign.tenantId).not.toBe(home.tenantId)

        async function homeActor(label: string, features: string[]) {
          const actor = scoped(await createMinimalRoleUser(request, { label: `identifiers-${label}`, features }))
          expect(getTokenContext(actor.token)).toEqual(home)
          return actor
        }

        await provide({
          sibling, foreign,
          wildcard: await homeActor('wildcard', ['customers.companies.*']),
          viewer: await homeActor('viewer', [view]),
          denied: await homeActor('denied', ['customers.people.view']),
          manageOnly: await homeActor('writer', [manage]),
        })
      } finally {
        for (const cleanup of cleanups.reverse()) await cleanup()
      }
    })
  }, { scope: 'worker', timeout: 120_000 }],
  createCompany: async ({ request }, provide) => {
    const created: { actor: Actor; id: string }[] = []
    try {
      await provide(async (actor, value) => {
        const displayName = `Company ${randomUUID()}`
        const result = await json<{ id: string }>(apiRequest(request, 'POST', companiesPath, {
          token: actor.token, headers: scopeHeaders(actor), data: { displayName }, retryTransport: false,
        }), 201)
        const companyEntityId = expectId(result.id, 'Company ID')
        created.push({ actor, id: companyEntityId })
        const { id, updatedAt } = await json<Identifier>(identifiers(request, actor).create(companyEntityId, value), 201)
        expect(id).toEqual(expect.any(String))
        expect(updatedAt).toEqual(expect.any(String))
        return { company: { companyEntityId, displayName }, identifier: { id, updatedAt } }
      })
    } finally {
      for (const { actor, id } of created) {
        await deleteGeneralEntityIfExists(request, actor.token, companiesPath, id, { headers: scopeHeaders(actor) })
      }
    }
  },
})

test('TC-CRM-IDENTIFIERS-002 duplicate previews show only the selected organization and exclude the current company', async ({ request, accounts, createCompany }) => {
  const value = `SC${randomUUID().slice(0, 8).toUpperCase()}`
  const home = await createCompany(accounts.wildcard, value)
  const sibling = await createCompany(accounts.sibling, value)
  const foreign = await createCompany(accounts.foreign, value)
  const switched = { ...accounts.sibling, organizationId: accounts.wildcard.organizationId }

  for (const [actor, { company }] of [
    [accounts.wildcard, home], [accounts.sibling, sibling], [switched, home], [accounts.foreign, foreign],
  ] as const) {
    const api = identifiers(request, actor)
    const preview = await status(api.preview(value.toLowerCase()), 200)
    expect(preview.headers()['cache-control']).toContain('no-store')
    expect(await readJsonSafe(preview)).toEqual({ matches: [company], truncated: false })
    expect(await json(api.preview(value, company.companyEntityId))).toEqual({ matches: [], truncated: false })
  }

  const other = await createCompany(accounts.wildcard, value)
  const api = identifiers(request, accounts.wildcard)
  expect(await json(api.preview(value, home.company.companyEntityId))).toEqual({ matches: [other.company], truncated: false })
  await status(api.byId(home.identifier.id, home.company.companyEntityId), 200)
  const missing = await json(api.byId(randomUUID(), other.company.companyEntityId), 404)
  expect(await json(api.byId(home.identifier.id, other.company.companyEntityId), 404)).toEqual(missing)
})

test('TC-CRM-IDENTIFIERS-002 uses the parent organization when a superadmin has no selection', async ({ request, accounts, createCompany }) => {
  const { company } = await createCompany(accounts.sibling, 'SC001122')
  const token = await withCredentialIsolatedRequest((login) => getAuthToken(login, 'superadmin'))
  const home = getTokenContext(token)
  expect(home.tenantId).toBe(accounts.sibling.tenantId)
  expect(home.organizationId).not.toBe(accounts.sibling.organizationId)
  const data = { ...registration, companyEntityId: company.companyEntityId, value: 'SC003344' }
  const created = await json<Identifier>(apiRequest(request, 'POST', identifiersPath, { token, data, retryTransport: false }), 201)
  const owner = identifiers(request, accounts.sibling)
  expect(await json(owner.byId(created.id))).toMatchObject({ items: [{ id: created.id, value: data.value }] })
  const selected = identifiers(request, { token, ...home })
  await status(selected.create(company.companyEntityId, 'SC005566'), 404)
  expect(await json(owner.list(company.companyEntityId))).toMatchObject({ total: 2 })
})

test('TC-CRM-IDENTIFIERS-002 mirrors explicit company VAT writes in a second permitted organization', async ({ request, accounts }) => {
  const { token, organizationId: target } = accounts.sibling
  const home = { token, ...getTokenContext(token) }
  const headers = scopeHeaders(home)
  const created = await json<{ id: string }>(apiRequest(request, 'POST', companiesPath, {
    token, headers, data: { displayName: `VAT ${randomUUID()}`, organizationId: target, taxId: 'DE 007' }, retryTransport: false,
  }), 201)
  const id = expectId(created.id, 'Company with explicit organization')
  try {
    const owner = identifiers(request, accounts.sibling)
    expect(await json(owner.list(id))).toMatchObject({ items: [{ value: 'DE 007', isPrimary: true }] })
    await status(identifiers(request, home).list(id), 404)
    const detail = await json<{ company: { updatedAt: string } }>(apiRequest(request, 'GET', `${companiesPath}/${id}`, {
      token, headers: scopeHeaders(accounts.sibling),
    }))
    await status(apiRequest(request, 'PUT', companiesPath, {
      token, headers: { ...headers, [OPTIMISTIC_LOCK_HEADER_NAME]: detail.company.updatedAt },
      data: { id, organizationId: target, taxId: 'DE 008' }, retryTransport: false,
    }), 200)
    expect(await json(owner.list(id))).toMatchObject({ items: [{ value: 'DE 008', isPrimary: true }] })
  } finally {
    await deleteGeneralEntityIfExists(request, token, companiesPath, id, { headers: scopeHeaders(accounts.sibling) })
  }
})

test('TC-CRM-IDENTIFIERS-002 a company wildcard cannot read, preview or change identifiers in another organization or tenant', async ({ request, accounts, createCompany }) => {
  const api = identifiers(request, accounts.wildcard)
  const missing = await json(api.byId(randomUUID()), 404)
  for (const owner of [accounts.sibling, accounts.foreign]) {
    const value = `GB${randomUUID().slice(0, 8).toUpperCase()}`
    const { company: { companyEntityId }, identifier } = await createCompany(owner, value)
    expect(await json(api.list(companyEntityId), 404)).toEqual(missing)
    expect(await json(api.byId(identifier.id), 404)).toEqual(missing)
    await status(api.preview(value, companyEntityId), 404)
    await status(api.create(companyEntityId, `${value}A`), 404)
    await status(api.update(identifier, `${value}B`), 404)
    await status(api.remove(identifier), 404)
    expect(await json(identifiers(request, owner).list(companyEntityId))).toMatchObject({
      total: 1, items: [{ ...identifier, companyEntityId, value }],
    })
  }
})

test('TC-CRM-IDENTIFIERS-002 company grants separate reads and writes and previews require both permissions', async ({ request, accounts, createCompany }) => {
  const value = `NI${randomUUID().slice(0, 8).toUpperCase()}`
  const { company: { companyEntityId }, identifier } = await createCompany(accounts.wildcard, value)
  const viewer = identifiers(request, accounts.viewer)
  const expected = { total: 1, items: [{ ...identifier, companyEntityId, value }] }
  expect(await json(viewer.list(companyEntityId))).toMatchObject(expected)
  expect(await json(viewer.byId(identifier.id))).toMatchObject(expected)
  for (const actor of [accounts.denied, accounts.manageOnly]) {
    const api = identifiers(request, actor)
    await status(api.list(companyEntityId), 403)
    await status(api.byId(identifier.id), 403)
  }
  for (const actor of [accounts.viewer, accounts.denied, accounts.manageOnly]) {
    const api = identifiers(request, actor)
    await status(api.preview(value), 403)
    await status(api.preview(value, companyEntityId), 403)
  }
  for (const actor of [accounts.viewer, accounts.denied]) {
    const api = identifiers(request, actor)
    await status(api.create(companyEntityId, `${value}A`), 403)
    await status(api.update(identifier, `${value}B`), 403)
    await status(api.remove(identifier), 403)
  }
  const wildcard = identifiers(request, accounts.wildcard)
  expect(await json(wildcard.list(companyEntityId))).toMatchObject(expected)
  const updated = await json<{ updatedAt: string }>(wildcard.update(identifier, `${value}C`))
  expect(await json(viewer.byId(identifier.id))).toMatchObject({ items: [{ value: `${value}C`, updatedAt: updated.updatedAt }] })
  await status(wildcard.remove({ ...identifier, updatedAt: updated.updatedAt }), 200)
  expect(await json(viewer.list(companyEntityId))).toMatchObject({ total: 0, items: [] })
  const writer = identifiers(request, accounts.manageOnly)
  const created = await json<Identifier>(writer.create(companyEntityId, value), 201)
  expect(await json(viewer.list(companyEntityId))).toMatchObject({ total: 1, items: [{ id: created.id, value }] })
})

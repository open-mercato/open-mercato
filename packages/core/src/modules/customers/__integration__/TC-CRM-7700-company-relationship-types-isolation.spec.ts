import { randomUUID } from 'node:crypto'
import { expect, test as base, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture, createRoleFixture, createUserFixture,
  deleteOrganizationIfExists, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { createDealFixture, createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { deleteGeneralEntityIfExists, expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { serializeTree } from '@open-mercato/shared/lib/query/advanced-filter'
import { relationshipTypeFixtures } from './helpers/companyRelationshipTypeFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'auth', 'directory'] }

const companiesPath = '/api/customers/companies'
const dictionaryPath = '/api/customers/dictionaries/company_relationship_types'

type Scope = { tenantId: string; organizationId: string }
type Actor = Scope & { token: string }
type Accounts = {
  root: string
  parentReader: Actor
  siblingReader: Actor
  companyManager: Actor
  siblingManager: Actor
  parentManager: Actor
  noDictionaryRead: Actor
  sibling: Scope
  foreign: Scope
}
type DictionaryItem = { id: string; value: string; label: string; organizationId: string; isInherited: boolean }
type CompanyList = { total: number; items: { id: string; relationship_type: string[] }[] }

function orgHeaders({ tenantId, organizationId }: Scope) {
  return { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` }
}

async function json<T>(response: APIResponse, status = 200): Promise<T> {
  expect(response.status(), await response.text()).toBe(status)
  const body = await readJsonSafe<T>(response)
  expect(body).not.toBeNull()
  return body!
}

const test = base.extend<Record<never, never>, { accounts: Accounts }>({
  accounts: [async ({}, run) => {
    await withCredentialIsolatedRequest(async (request) => {
      const root = await withCredentialIsolatedRequest((login) => getAuthToken(login, 'superadmin'))
      const admin = await withCredentialIsolatedRequest((login) => getAuthToken(login, 'admin'))
      const { tenantId } = getTokenContext(admin)
      const marker = randomUUID()
      const organizations: string[] = []
      const roles: string[] = []
      const users: string[] = []
      let foreignTenantId: string | null = null

      async function organization(label: string, tenant: string, parentId?: string): Promise<Scope> {
        const organizationId = await createOrganizationFixture(request, root, {
          name: `Company types ${label} ${marker}`, tenantId: tenant, parentId,
        })
        organizations.push(organizationId)
        return { tenantId: tenant, organizationId }
      }

      async function actor(home: Scope, label: string, features: string[], allowed = [home.organizationId]): Promise<Actor> {
        const name = `types-${label}-${marker}`
        const roleId = await createRoleFixture(request, root, { name, tenantId: home.tenantId })
        roles.push(roleId)
        await setRoleAclFeatures(request, root, { roleId, features, organizations: allowed })
        const email = `${name}@example.test`
        const password = `Qa1!${randomUUID()}`
        const userId = await createUserFixture(request, root, { email, password, organizationId: home.organizationId, roles: [roleId] })
        users.push(userId)
        const token = await withCredentialIsolatedRequest((login) => getAuthToken(login, email, password))
        expect(getTokenContext(token)).toEqual(home)
        return { ...home, token }
      }

      try {
        const parent = await organization('parent', tenantId)
        const child = await organization('child', tenantId, parent.organizationId)
        const sibling = await organization('sibling', tenantId, parent.organizationId)
        const createdTenant = await json<{ id: string }>(await apiRequest(request, 'POST', '/api/directory/tenants', {
          token: root, data: { name: `Company types foreign ${marker}` },
        }), 201)
        foreignTenantId = expectId(createdTenant.id, 'Foreign tenant id')
        const foreign = await organization('foreign', foreignTenantId)
        const view = ['customers.companies.view']
        const parentReader = await actor(parent, 'parent', view)
        const siblingReader = await actor(child, 'siblings', view, [child.organizationId, sibling.organizationId])
        const companyManager = await actor(child, 'manager', [...view, 'customers.companies.manage'])
        const siblingManager = await actor(child, 'sibling-manager', [...view, 'customers.companies.manage'], [child.organizationId, sibling.organizationId])
        const parentManager = await actor(parent, 'parent-manager', [...view, 'customers.companies.manage'])
        const noDictionaryRead = await actor(child, 'no-read', [])
        await run({ root, parentReader, siblingReader, companyManager, siblingManager, parentManager, noDictionaryRead, sibling, foreign })
      } finally {
        for (const id of users.reverse()) await deleteUserIfExists(request, root, id)
        for (const id of roles.reverse()) await deleteRoleIfExists(request, root, id)
        for (const id of organizations.reverse()) await deleteOrganizationIfExists(request, root, id)
        await deleteGeneralEntityIfExists(request, root, '/api/directory/tenants', foreignTenantId)
      }
    })
  }, { scope: 'worker', timeout: 120_000 }],
})

test('TC-CRM-7700 company-only readers see options and list values, and cannot create or change classified companies', async ({ request, accounts }) => {
  const viewer = accounts.siblingReader
  const auth = { token: viewer.token, headers: orgHeaders(viewer) }
  const fixtures = relationshipTypeFixtures(request, accounts.root, viewer)
  const marker = randomUUID()
  try {
    const option = await fixtures.createOption(`type-${marker}`)
    const companyId = await fixtures.createCompany(`View company ${marker}`, [option.token])
    const dictionary = await json<{ items: DictionaryItem[] }>(await apiRequest(request, 'GET', dictionaryPath, auth))
    expect(dictionary.items).toContainEqual(expect.objectContaining({ id: option.id, value: option.value, label: option.label }))
    const list = await json<CompanyList>(await apiRequest(request, 'GET', `${companiesPath}?id=${companyId}`, auth))
    expect(list).toMatchObject({ total: 1, items: [{ id: companyId, relationship_type: [option.token] }] })

    const before = await fixtures.company(companyId)
    const update = await apiRequest(request, 'PUT', companiesPath, {
      ...auth, headers: { ...auth.headers, [OPTIMISTIC_LOCK_HEADER_NAME]: before.updatedAt }, data: { id: companyId, relationshipType: [] },
    })
    expect(update.status()).toBe(403)
    expect(await fixtures.company(companyId)).toMatchObject({ relationshipType: [option.token], updatedAt: before.updatedAt })

    const deniedName = `DeniedCompany${randomUUID().replaceAll('-', '')}`
    const create = await apiRequest(request, 'POST', companiesPath, {
      ...auth, data: { displayName: deniedName, relationshipType: [option.token] },
    })
    if (create.status() === 201) fixtures.trackCompany((await json<{ id: string }>(create, 201)).id)
    expect(create.status()).toBe(403)
    const after = await json<CompanyList>(await apiRequest(request, 'GET', `${companiesPath}?${new URLSearchParams({ search: deniedName })}`, auth))
    expect(after).toMatchObject({ total: 0, items: [] })
  } finally {
    await fixtures.cleanup()
  }
})

test('TC-CRM-7700 dictionary writes require settings management and reads require a dictionary-read feature', async ({ request, accounts }) => {
  const manager = accounts.companyManager
  const auth = { token: manager.token, headers: orgHeaders(manager) }
  const fixtures = relationshipTypeFixtures(request, accounts.root, manager)
  const forbiddenValue = `forbidden-${randomUUID()}`
  try {
    const existing = await fixtures.createOption(`existing-${randomUUID()}`)
    const create = await apiRequest(request, 'POST', dictionaryPath, { ...auth, data: { value: forbiddenValue, label: forbiddenValue } })
    if (create.status() === 201) fixtures.trackOption((await json<{ id: string }>(create, 201)).id)
    expect(create.status()).toBe(403)
    const entryPath = `${dictionaryPath}/${existing.id}`
    expect((await apiRequest(request, 'PATCH', entryPath, { ...auth, data: { label: 'Denied label' } })).status()).toBe(403)
    expect((await apiRequest(request, 'DELETE', entryPath, auth)).status()).toBe(403)
    const { items } = await json<{ items: DictionaryItem[] }>(await apiRequest(request, 'GET', dictionaryPath, auth))
    expect(items).toContainEqual(expect.objectContaining({ id: existing.id, label: existing.label }))
    expect(items.map(({ value }) => value)).not.toContain(forbiddenValue)

    const denied = accounts.noDictionaryRead
    const read = await apiRequest(request, 'GET', dictionaryPath, { token: denied.token, headers: orgHeaders(denied) })
    expect(read.status()).toBe(403)
    expect(await read.text()).not.toContain(existing.value)
  } finally {
    await fixtures.cleanup()
  }
})

test('TC-CRM-7700 switching between authorized sibling organizations shows only local and ancestor dictionary options', async ({ request, accounts }) => {
  const viewer = accounts.siblingReader
  const parent = relationshipTypeFixtures(request, accounts.root, accounts.parentReader)
  const child = relationshipTypeFixtures(request, accounts.root, viewer)
  const sibling = relationshipTypeFixtures(request, accounts.root, accounts.sibling)
  const marker = randomUUID()
  try {
    const inherited = await parent.createOption(`parent-${marker}`)
    const left = await child.createOption(`child-${marker}`)
    const right = await sibling.createOption(`sibling-${marker}`)
    for (const [scope, local, excluded] of [[viewer, left, right], [accounts.sibling, right, left]] as const) {
      const response = await apiRequest(request, 'GET', `${dictionaryPath}?organizationId=${scope.organizationId}`, {
        token: viewer.token, headers: orgHeaders(viewer),
      })
      const { items } = await json<{ items: DictionaryItem[] }>(response)
      expect(items).toContainEqual(expect.objectContaining({ id: local.id, organizationId: scope.organizationId, isInherited: false }))
      expect(items).toContainEqual(expect.objectContaining({ id: inherited.id, organizationId: accounts.parentReader.organizationId, isInherited: true }))
      expect(items.map(({ id }) => id)).not.toContain(excluded.id)
    }
  } finally {
    await Promise.all([child.cleanup(), sibling.cleanup(), parent.cleanup()])
  }
})

test('TC-CRM-7700 parent lists hydrate descendant types and filtered exports respect the selected organization and tenant', async ({ request, accounts }) => {
  const parent = relationshipTypeFixtures(request, accounts.root, accounts.parentReader)
  const child = relationshipTypeFixtures(request, accounts.root, accounts.companyManager)
  const sibling = relationshipTypeFixtures(request, accounts.root, accounts.sibling)
  const foreign = relationshipTypeFixtures(request, accounts.root, accounts.foreign)
  const marker = randomUUID()
  try {
    const inherited = await parent.createOption(`scope-${marker}`)
    const foreignOption = await foreign.createOption(inherited.value)
    const left = await child.createCompany(`Child ${marker}`, [inherited.token])
    const right = await sibling.createCompany(`Sibling ${marker}`, [inherited.token])
    const outside = await foreign.createCompany(`Foreign ${marker}`, [foreignOption.token])
    const unclassified = await child.createCompany(`Unclassified ${marker}`)

    const ids = [left, right, outside, unclassified].join(',')
    const parentAuth = { token: accounts.parentReader.token, headers: orgHeaders(accounts.parentReader) }
    const list = await json<CompanyList>(await apiRequest(request, 'GET', `${companiesPath}?ids=${ids}`, parentAuth))
    expect(list.total).toBe(3)
    expect(Object.fromEntries(list.items.map((row) => [row.id, row.relationship_type]))).toEqual({
      [left]: [inherited.token], [right]: [inherited.token], [unclassified]: [],
    })

    const filters = serializeTree({ root: {
      type: 'group', id: 'root', combinator: 'and',
      children: [{ type: 'rule', id: 'type', field: 'relationship_type', operator: 'has_any_of', value: [inherited.token] }],
    } })
    for (const [reader, expectedIds] of [[accounts.parentReader, [left, right]], [accounts.companyManager, [left]]] as const) {
      const auth = { token: reader.token, headers: orgHeaders(reader) }
      const query = new URLSearchParams(filters)
      const filtered = await json<CompanyList>(await apiRequest(request, 'GET', `${companiesPath}?${query}`, auth))
      const expected = Object.fromEntries(expectedIds.map((id) => [id, [inherited.token]]))
      expect(filtered.total).toBe(expectedIds.length)
      expect(Object.fromEntries(filtered.items.map((row) => [row.id, row.relationship_type]))).toEqual(expected)

      query.set('format', 'json')
      query.set('exportScope', 'view')
      const exported = await apiRequest(request, 'GET', `${companiesPath}?${query}`, auth)
      expect(exported.headers()['content-disposition']).toContain('attachment')
      const rows = await json<{ Id: string; 'Relationship Type': string[] }[]>(exported)
      expect(rows).toHaveLength(expectedIds.length)
      expect(Object.fromEntries(rows.map((row) => [row.Id, row['Relationship Type']]))).toEqual(expected)
    }
  } finally {
    await Promise.all([child.cleanup(), sibling.cleanup(), foreign.cleanup(), parent.cleanup()])
  }
})

test('TC-CRM-7700 company detail and classification updates return 404 outside the manager’s organization and tenant', async ({ request, accounts }) => {
  const manager = accounts.companyManager
  const auth = { token: manager.token, headers: orgHeaders(manager) }
  const sibling = relationshipTypeFixtures(request, accounts.root, accounts.sibling)
  const foreign = relationshipTypeFixtures(request, accounts.root, accounts.foreign)
  try {
    for (const owner of [sibling, foreign]) {
      const option = await owner.createOption(`hidden-${randomUUID()}`)
      const hiddenId = await owner.createCompany(`Hidden company ${randomUUID()}`, [option.token])
      const read = await apiRequest(request, 'GET', `${companiesPath}/${hiddenId}`, auth)
      expect(read.status()).toBe(404)
      const update = await apiRequest(request, 'PUT', companiesPath, { ...auth, data: { id: hiddenId, relationshipType: [] } })
      expect(update.status()).toBe(404)
      expect((await owner.company(hiddenId)).relationshipType).toEqual([option.token])
    }
  } finally {
    await Promise.all([sibling.cleanup(), foreign.cleanup()])
  }
})

test('TC-CRM-7700 a manager of two sibling organizations can only assign types from the company’s own organization chain', async ({ request, accounts }) => {
  const manager = accounts.siblingManager
  const child = relationshipTypeFixtures(request, accounts.root, manager)
  const sibling = relationshipTypeFixtures(request, accounts.root, accounts.sibling)
  const marker = randomUUID()
  try {
    const siblingOnly = await sibling.createOption(`sibling-only-${marker}`)
    const childCompany = await child.createCompany(`Child classified ${marker}`)
    const siblingCompany = await sibling.createCompany(`Sibling classified ${marker}`)

    const before = await child.company(childCompany)
    const denied = await apiRequest(request, 'PUT', companiesPath, {
      token: manager.token,
      headers: { ...orgHeaders(manager), [OPTIMISTIC_LOCK_HEADER_NAME]: before.updatedAt },
      data: { id: childCompany, relationshipType: [siblingOnly.token] },
    })
    expect(denied.status(), await denied.text()).toBe(400)
    expect(await readJsonSafe(denied)).toMatchObject({ fieldErrors: { relationshipType: expect.stringMatching(/\S/) } })
    expect(await child.company(childCompany)).toMatchObject({ relationshipType: [], updatedAt: before.updatedAt })

    const siblingBefore = await sibling.company(siblingCompany)
    const allowed = await apiRequest(request, 'PUT', companiesPath, {
      token: manager.token,
      headers: { ...orgHeaders(accounts.sibling), [OPTIMISTIC_LOCK_HEADER_NAME]: siblingBefore.updatedAt },
      data: { id: siblingCompany, relationshipType: [siblingOnly.token] },
    })
    expect(allowed.status(), await allowed.text()).toBe(200)
    expect((await sibling.company(siblingCompany)).relationshipType).toEqual([siblingOnly.token])
  } finally {
    await Promise.all([child.cleanup(), sibling.cleanup()])
  }
})

test('TC-CRM-7700 a parent-scope manager validates types against the edited company’s organization, not the selected one', async ({ request, accounts }) => {
  const manager = accounts.parentManager
  const auth = { token: manager.token, headers: orgHeaders(manager) }
  const child = relationshipTypeFixtures(request, accounts.root, accounts.companyManager)
  const sibling = relationshipTypeFixtures(request, accounts.root, accounts.sibling)
  const marker = randomUUID()
  try {
    const childOnly = await child.createOption(`child-only-${marker}`)
    const siblingOnly = await sibling.createOption(`other-child-only-${marker}`)
    const companyId = await child.createCompany(`Parent-scope edit ${marker}`)

    const before = await child.company(companyId)
    const allowed = await apiRequest(request, 'PUT', companiesPath, {
      ...auth,
      headers: { ...auth.headers, [OPTIMISTIC_LOCK_HEADER_NAME]: before.updatedAt },
      data: { id: companyId, relationshipType: [childOnly.token] },
    })
    expect(allowed.status(), await allowed.text()).toBe(200)
    const saved = await child.company(companyId)
    expect(saved.relationshipType).toEqual([childOnly.token])

    const denied = await apiRequest(request, 'PUT', companiesPath, {
      ...auth,
      headers: { ...auth.headers, [OPTIMISTIC_LOCK_HEADER_NAME]: saved.updatedAt },
      data: { id: companyId, relationshipType: [childOnly.token, siblingOnly.token] },
    })
    expect(denied.status(), await denied.text()).toBe(400)
    expect(await readJsonSafe(denied)).toMatchObject({ fieldErrors: { relationshipType: expect.stringMatching(/\S/) } })
    expect(await child.company(companyId)).toMatchObject({ relationshipType: [childOnly.token], updatedAt: saved.updatedAt })
  } finally {
    await Promise.all([child.cleanup(), sibling.cleanup()])
  }
})

test('TC-CRM-7700 people and deal updates ignore the company-only field while saving their own changes', async ({ request }) => {
  const token = await withCredentialIsolatedRequest((login) => getAuthToken(login, 'admin'))
  const fixtures = relationshipTypeFixtures(request, token)
  const marker = randomUUID()
  let personId: string | null = null
  let dealId: string | null = null
  try {
    const option = await fixtures.createOption(`owner-${marker}`)
    const companyId = await fixtures.createCompany(`Linked company ${marker}`, [option.token])
    personId = await createPersonFixture(request, token, { firstName: 'Linked', lastName: marker, displayName: `Linked person ${marker}`, companyEntityId: companyId })
    dealId = await createDealFixture(request, token, { title: `Linked deal ${marker}`, companyIds: [companyId] })

    for (const [collection, field, id] of [['people', 'person', personId], ['deals', 'deal', dealId]] as const) {
      const path = `/api/customers/${collection}`
      const description = `Changed ${collection} ${marker}`
      const response = await apiRequest(request, 'PUT', path, {
        token, data: { id, description, relationshipType: [`unknown-${marker}`] },
      })
      expect(response.status(), await response.text()).toBe(200)
      const detail = await json<Record<string, Record<string, unknown>>>(await apiRequest(request, 'GET', `${path}/${id}`, { token }))
      expect(detail[field]).toMatchObject({ id, description })
      expect(detail[field]).not.toHaveProperty('relationshipType')
      expect(detail[field]).not.toHaveProperty('relationship_type')
    }
    expect((await fixtures.company(companyId)).relationshipType).toEqual([option.token])
  } finally {
    await deleteEntityIfExists(request, token, '/api/customers/deals', dealId)
    await deleteEntityIfExists(request, token, '/api/customers/people', personId)
    await fixtures.cleanup()
  }
})

import { randomUUID } from 'node:crypto'
import { expect, test as base, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture, createUserFixture, deleteOrganizationIfExists, deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient, type IntegrationDbClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { deleteGeneralEntityIfExists, expectId, getTokenContext, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { expectOperation, redoOk, skipIfUndoTestsDisabled, undoByToken, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'
import { OPTIMISTIC_LOCK_CONFLICT_CODE, OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { serializeTree } from '@open-mercato/shared/lib/query/advanced-filter'

export const integrationMeta = { dependsOnModules: ['customers', 'auth', 'directory', 'audit_logs'] }

const companiesPath = '/api/customers/companies'
const manage = ['customers.companies.view', 'customers.companies.manage', 'customers.people.manage', 'audit_logs.undo_self', 'audit_logs.redo_self']
type Scope = { tenantId: string; organizationId: string }
type Actor = Scope & { token: string }
type Accounts = { root: string; primary: Actor; secondary: Actor; viewer: Actor; noView: Actor }
type Company = { id: string; displayName: string }
type CompanyRef = Company & { isActive: boolean; updatedAt: string }
type Detail = { company: CompanyRef; profile: { id: string; parentCompanyId?: string | null }; parentCompanyId: string | null; parentCompany: CompanyRef | null }
type Tree = { company: CompanyRef; ancestors: CompanyRef[]; parent: CompanyRef | null; children: CompanyRef[]; total: number; page: number; pageSize: number }
type List = { items: { id: string; parent_company_id: string | null }[]; total: number }
type Fields = Record<string, unknown>
type Mutation = { method: 'PUT' | 'POST' | 'DELETE'; data: Fields; version?: string }

async function status(response: APIResponse, expected: number) {
  expect(response.status(), await response.text()).toBe(expected)
  return response
}

async function json<T>(response: APIResponse, expected = 200): Promise<T> {
  await status(response, expected)
  const body = await readJsonSafe<T>(response)
  expect(body).not.toBeNull()
  return body!
}

async function fieldError(response: APIResponse, message: RegExp, expected = 400) {
  expect(await json(response, expected)).toMatchObject({
    error: expect.stringMatching(message), fieldErrors: { parentCompanyId: expect.stringMatching(message) },
  })
}

async function hierarchyConflict(response: APIResponse, message: RegExp) {
  expect(await json(response, 409)).toMatchObject({ code: 'company_hierarchy_conflict', error: expect.stringMatching(message) })
}

async function errorCode(response: APIResponse, expected: number, code: string) {
  expect(await json(response, expected)).toMatchObject({ code })
}

async function expectDependents(response: APIResponse) {
  expect(await json(response, 422)).toMatchObject({ code: 'COMPANY_HAS_DEPENDENTS', error: expect.stringMatching(/child companies \(1\)/i) })
}

class CompanyFixtures {
  private readonly created = new Map<string, Actor>()

  constructor(readonly request: APIRequestContext, readonly actor: Actor) {}

  send(method: string, path: string, actor = this.actor, data?: Fields, version?: string) {
    return apiRequest(this.request, method, path, {
      token: actor.token, data, retryTransport: false,
      headers: {
        Cookie: `om_selected_tenant=${actor.tenantId}; om_selected_org=${actor.organizationId}`,
        'Accept-Language': 'en',
        ...(version ? { [OPTIMISTIC_LOCK_HEADER_NAME]: version } : {}),
      },
    })
  }

  async mutate({ method, data, version }: Mutation, actor = this.actor) {
    const response = await this.send(method, companiesPath, actor, method === 'POST' ? { tenantId: actor.tenantId, organizationId: actor.organizationId, ...data } : data, version)
    if (method === 'POST' && response.status() === 201) {
      const { id } = await json<{ id: string }>(response, 201)
      const manager = actor.organizationId === this.actor.organizationId ? this.actor : actor
      this.created.set(expectId(id, 'Company create should return its entity id'), manager)
    }
    return response
  }

  async create(label: string, fields: Fields = {}, actor = this.actor): Promise<Company> {
    const displayName = `HIER ${label} ${randomUUID()}`
    const response = await this.mutate({ method: 'POST', data: { displayName, ...fields } }, actor)
    const { id } = await json<{ id: string }>(response, 201)
    return { id, displayName }
  }

  put(id: string, fields: Fields, actor = this.actor, version?: string) {
    return this.mutate({ method: 'PUT', data: { id, ...fields }, version }, actor)
  }

  remove(id: string, actor = this.actor) {
    return this.mutate({ method: 'DELETE', data: { id } }, actor)
  }

  async detail(id: string, actor = this.actor) {
    return json<Detail>(await this.send('GET', `${companiesPath}/${id}`, actor))
  }

  async tree(id: string, params: Record<string, string> = {}) {
    return json<Tree>(await this.send('GET', `${companiesPath}/${id}/hierarchy?${new URLSearchParams(params)}`))
  }

  async list(parentCompanyId: string, params: Record<string, string> = {}, actor = this.actor) {
    const query = new URLSearchParams({ parentCompanyId, ...params })
    return json<List>(await this.send('GET', `${companiesPath}?${query}`, actor))
  }

  async cleanup() {
    if (!this.created.size) return
    const { rows } = await withClient((client) => client.query<{ id: string; parent: string | null }>(
      'select entity_id as id, parent_company_id as parent from customer_companies where entity_id = any($1::uuid[])',
      [[...this.created.keys()]],
    ))
    const remaining = new Map(rows.map(({ id, parent }) => [id, parent]))
    while (remaining.size) {
      const parents = new Set(remaining.values())
      const leaves = [...remaining.keys()].filter((id) => !parents.has(id))
      if (!leaves.length) {
        const id = remaining.keys().next().value!
        await status(await this.put(id, { parentCompanyId: null }, this.created.get(id)), 200)
        remaining.set(id, null)
        continue
      }
      for (const id of leaves) {
        await status(await this.remove(id, this.created.get(id)), 200)
        remaining.delete(id)
      }
    }
  }
}

async function chain(api: CompanyFixtures, depth: number) {
  const nodes: Company[] = []
  for (let level = 0; level <= depth; level++) {
    nodes.push(await api.create(`depth-${level}`, { parentCompanyId: nodes.at(-1)?.id ?? null }))
  }
  return nodes
}

async function createActor(request: APIRequestContext, root: string, scope: Scope, features: string[], userIds: string[]): Promise<Actor> {
  const email = `hier-${randomUUID()}@example.test`
  const password = `Fixture-${randomUUID()}!`
  const userId = await createUserFixture(request, root, { email, password, organizationId: scope.organizationId, roles: [] })
  userIds.push(userId)
  await status(await apiRequest(request, 'PUT', '/api/auth/users/acl', {
    token: root, data: { userId, tenantId: scope.tenantId, features, organizations: [scope.organizationId] },
  }), 200)
  const token = await withCredentialIsolatedRequest((login) => getAuthToken(login, email, password))
  expect(getTokenContext(token)).toEqual(scope)
  return { ...scope, token }
}

const test = base.extend<{
  api: CompanyFixtures
  deepChain: Company[]
}, {
  accounts: Accounts
  otherScopes: { sibling: Actor; foreign: Actor }
}>({
  accounts: [async ({}, provide) => {
    await withCredentialIsolatedRequest(async (request) => {
      const { tenantId } = getTokenContext(await withCredentialIsolatedRequest((login) => getAuthToken(login, 'admin')))
      const root = await getAuthToken(request, 'superadmin')
      const organizationId = await createOrganizationFixture(request, root, { tenantId, name: `HIER ${randomUUID()}` })
      const userIds: string[] = []
      try {
        const actor = (features: string[]) => createActor(request, root, { organizationId, tenantId }, features, userIds)
        const primary = await actor(manage)
        const secondary = await actor(manage)
        const viewer = await actor(['customers.companies.view'])
        const noView = await actor(['customers.people.view'])
        await provide({ root, primary, secondary, viewer, noView })
      } finally {
        for (const id of userIds) await deleteUserIfExists(request, root, id)
        await deleteOrganizationIfExists(request, root, organizationId)
      }
    })
  }, { scope: 'worker', timeout: 120_000 }],
  otherScopes: [async ({ accounts }, provide) => {
    await withCredentialIsolatedRequest(async (request) => {
      const { root, primary } = accounts
      const siblingId = await createOrganizationFixture(request, root, { tenantId: primary.tenantId, name: `HIER sibling ${randomUUID()}` })
      const userIds: string[] = []
      let tenantId: string | null = null
      let organizationId: string | null = null
      try {
        const response = await apiRequest(request, 'POST', '/api/directory/tenants', { token: root, data: { name: `HIER tenant ${randomUUID()}` } })
        tenantId = expectId((await json<{ id: string }>(response, 201)).id, 'Tenant create should return its id')
        organizationId = await createOrganizationFixture(request, root, { tenantId, name: `HIER foreign ${randomUUID()}` })
        const sibling = await createActor(request, root, { tenantId: primary.tenantId, organizationId: siblingId }, manage, userIds)
        const foreign = await createActor(request, root, { tenantId, organizationId }, manage, userIds)
        await provide({ sibling, foreign })
      } finally {
        for (const id of userIds) await deleteUserIfExists(request, root, id)
        await deleteOrganizationIfExists(request, root, organizationId)
        await deleteGeneralEntityIfExists(request, root, '/api/directory/tenants', tenantId)
        await deleteOrganizationIfExists(request, root, siblingId)
      }
    })
  }, { scope: 'worker', timeout: 120_000 }],
  api: [async ({ request, accounts }, provide) => {
    const api = new CompanyFixtures(request, accounts.primary)
    try {
      await provide(api)
    } finally {
      await api.cleanup()
    }
  }, { timeout: 300_000 }],
  deepChain: [async ({ api }, provide) => {
    await provide(await chain(api, 32))
  }, { timeout: 120_000 }],
})

function lockKey(scope: Scope) {
  return `customers:company-hierarchy:${scope.tenantId.toLowerCase()}:${scope.organizationId.toLowerCase()}`
}

async function blockedPids(observer: IntegrationDbClient, holder: number, count: number, deadline: number) {
  do {
    const result = await observer.query<{ pid: number }>(
      `select pid from pg_stat_activity
       where $1 = any(pg_blocking_pids(pid)) and wait_event = 'advisory'`,
      [holder],
    )
    if (performance.now() >= deadline) break
    if (result.rows.length >= count) return result.rows.map(({ pid }) => pid)
    await new Promise((resolve) => setTimeout(resolve, 20))
  } while (performance.now() < deadline)
  throw new Error('[internal] contender did not block within window')
}

async function warm(api: CompanyFixtures, method: Mutation['method']) {
  const response = await api.mutate({ method, data: method === 'POST' ? { displayName: '' } : { id: randomUUID() } })
  await status(response, method === 'POST' ? 400 : 404)
}

async function race(api: CompanyFixtures, first: Mutation, second: Mutation) {
  await Promise.all([warm(api, first.method), warm(api, second.method)])
  return withClient((holder) => withClient(async (observer) => {
    const key = lockKey(api.actor)
    const [{ pid }] = (await holder.query<{ pid: number }>('select pg_backend_pid() as pid')).rows
    const pending: Promise<APIResponse>[] = []
    try {
      await holder.query('select pg_advisory_lock(hashtextextended($1, 0))', [key])
      pending.push(api.mutate(first), api.mutate(second))
      await blockedPids(observer, pid, 2, performance.now() + 5000)
    } finally {
      await holder.query('select pg_advisory_unlock(hashtextextended($1, 0))', [key])
      await Promise.allSettled(pending)
    }
    return Promise.all(pending)
  }))
}

test('HIER-001 create and read the parent entity, including an ineligible stored parent', async ({ api }) => {
  const parent = await api.create('parent')
  const child = await api.create('child', { parentCompanyId: parent.id })
  const parentDetail = await api.detail(parent.id)
  expect(parentDetail.profile.id).not.toBe(parent.id)
  const detail = await api.detail(child.id)
  expect(detail.parentCompanyId).toBe(parent.id)
  expect(detail.parentCompany).toMatchObject(parent)
  expect(detail.profile.parentCompanyId).toBe(parent.id)
  await withClient(async (client) => {
    await client.query('update customer_entities set deleted_at = now() where id = $1', [parent.id])
    try {
      expect(await api.detail(child.id)).toMatchObject({ parentCompanyId: parent.id, parentCompany: null })
    } finally {
      await client.query('update customer_entities set deleted_at = null where id = $1', [parent.id])
    }
  })
})

test('HIER-002 effective parent changes advance the version and stale no-ops conflict', async ({ api }) => {
  const parent = await api.create('parent')
  const replacement = await api.create('replacement')
  const child = await api.create('child')
  let version = (await api.detail(child.id)).company.updatedAt
  async function change(parentCompanyId: string | null) {
    await status(await api.put(child.id, { parentCompanyId }, api.actor, version), 200)
    const detail = await api.detail(child.id)
    expect(detail.parentCompanyId).toBe(parentCompanyId)
    expect(Date.parse(detail.company.updatedAt)).toBeGreaterThan(Date.parse(version))
    version = detail.company.updatedAt
  }
  const original = version
  await change(parent.id)
  for (const parentCompanyId of [parent.id, parent.id.toUpperCase()]) {
    await status(await api.put(child.id, { parentCompanyId }, api.actor, version), 200)
    expect((await api.detail(child.id)).company.updatedAt).toBe(version)
  }
  for (const parentCompanyId of [replacement.id, parent.id]) {
    await errorCode(await api.put(child.id, { parentCompanyId }, api.actor, original), 409, OPTIMISTIC_LOCK_CONFLICT_CODE)
  }
  await change(replacement.id)
  await status(await api.put(child.id, { displayName: 'Edited child' }), 200)
  const renamed = await api.detail(child.id)
  expect(renamed.parentCompanyId).toBe(replacement.id)
  version = renamed.company.updatedAt
  await change(null)
})

test('HIER-003 detail profile round-trips and a nested parent can replace the existing parent', async ({ api }) => {
  const parent = await api.create('parent')
  const next = await api.create('new-parent')
  const child = await api.create('child', {
    parentCompanyId: parent.id, ownerUserId: getTokenScope(api.actor.token).userId, industry: 'Retail',
    status: 'prospect', lifecycleStage: 'lead', source: 'direct', temperature: 'warm', renewalQuarter: 'Q2',
  })
  const { company, profile } = await api.detail(child.id)
  await status(await api.put(child.id, { ...company, profile }), 200)
  expect((await api.detail(child.id)).parentCompanyId).toBe(parent.id)
  await status(await api.put(child.id, { profile: { parentCompanyId: next.id } }), 200)
  expect((await api.detail(child.id)).parentCompanyId).toBe(next.id)
})

test('HIER-004 reject self-links and indistinguishable ineligible targets on create and update', async ({ api, otherScopes }) => {
  const child = await api.create('child')
  for (const parentCompanyId of [child.id, child.id.toUpperCase()]) {
    await fieldError(await api.put(child.id, { parentCompanyId }), /own parent/i)
  }
  const sibling = await api.create('sibling', {}, otherScopes.sibling)
  const foreign = await api.create('foreign', {}, otherScopes.foreign)
  const personId = await createPersonFixture(api.request, api.actor.token, { firstName: 'HIER', lastName: 'Person', displayName: `HIER person ${randomUUID()}` })
  try {
    for (const parentCompanyId of [personId, randomUUID(), sibling.id, foreign.id]) {
      await fieldError(await api.mutate({ method: 'POST', data: { displayName: 'Invalid parent', parentCompanyId } }), /parent company not found/i, 404)
      await fieldError(await api.put(child.id, { parentCompanyId }), /parent company not found/i, 404)
    }
    expect((await api.detail(child.id)).parentCompanyId).toBeNull()
  } finally {
    await deleteEntityIfExists(api.request, api.actor.token, '/api/customers/people', personId)
  }
})

test('HIER-005 a reverse edge is rejected inline without changing either company', async ({ api }) => {
  const first = await api.create('first')
  const second = await api.create('second')
  await status(await api.put(first.id, { parentCompanyId: second.id }), 200)
  const before = await api.detail(second.id)
  await hierarchyConflict(await api.put(second.id, { parentCompanyId: first.id }), /cycle/i)
  expect(await api.detail(second.id)).toMatchObject({ parentCompanyId: null, company: { updatedAt: before.company.updatedAt } })
  expect((await api.detail(first.id)).parentCompanyId).toBe(second.id)
})

test('HIER-006 enforce depth 32 on new children and on the entire moved subtree', async ({ api, deepChain }) => {
  await api.create('depth-32-child', { parentCompanyId: deepChain[31].id })
  const tooDeep = await api.mutate({ method: 'POST', data: { displayName: 'Depth 33', parentCompanyId: deepChain[32].id } })
  await fieldError(tooDeep, /32/)
  const [subtree] = await chain(api, 2)
  await status(await api.put(subtree.id, { parentCompanyId: deepChain[29].id }), 200)
  await fieldError(await api.put(subtree.id, { parentCompanyId: deepChain[30].id }), /32/)
  expect((await api.detail(subtree.id)).parentCompanyId).toBe(deepChain[29].id)
})

async function expectList(api: CompanyFixtures, parentId: string, expected: Company[], params?: Record<string, string>) {
  const result = await api.list(parentId, params)
  expect(result.total).toBe(expected.length)
  expect(result.items.map((item) => item.id).sort()).toEqual(expected.map(({ id }) => id).sort())
  for (const item of result.items) expect(item.parent_company_id).toBe(parentId)
}

test('HIER-007 direct children support filtering, pagination, IDs, CSV and organization scope', async ({ api, otherScopes }) => {
  const parent = await api.create('parent')
  const first = await api.create('first', { parentCompanyId: parent.id, status: 'lead' })
  const second = await api.create('second', { parentCompanyId: parent.id, status: 'customer' })
  const third = await api.create('third', { parentCompanyId: parent.id, status: 'lead' })
  const grandchild = await api.create('grandchild', { parentCompanyId: first.id, status: 'lead' })
  const children = [first, second, third]
  await expectList(api, parent.id, children)
  const filters = serializeTree({ root: {
    type: 'group', id: 'root', combinator: 'and',
    children: [{ type: 'rule', id: 'status', field: 'status', operator: 'equals', value: 'lead' }],
  } })
  await expectList(api, parent.id, [first, third], filters)
  await expectList(api, parent.id, [second], { ids: [grandchild.id, second.id].join(',') })
  const pages = await Promise.all(['1', '2'].map((page) => api.list(parent.id, { page, pageSize: '2', sortField: 'createdAt', sortDir: 'asc' })))
  expect(pages.map(({ total }) => total)).toEqual([3, 3])
  expect(pages.map(({ items }) => items.length)).toEqual([2, 1])
  expect(pages.flatMap(({ items }) => items.map(({ id }) => id)).sort()).toEqual(children.map(({ id }) => id).sort())

  const csv = await status(await api.send('GET', `${companiesPath}?format=csv&pageSize=2&parentCompanyId=${parent.id}`), 200)
  expect(csv.headers()['content-type']).toContain('text/csv')
  const [, ...lines] = (await csv.text()).trim().split(/\r?\n/)
  expect(lines).toHaveLength(3)
  for (const child of children) expect(lines.filter((line) => line.includes(child.displayName))).toHaveLength(1)

  const other = await api.create('other-org-parent', {}, otherScopes.sibling)
  await api.create('other-org-child', { parentCompanyId: other.id }, otherScopes.sibling)
  await expectList(api, other.id, [])
})

test('HIER-007 both filtered lists and totals track a move and its undo', async ({ api }) => {
  skipIfUndoTestsDisabled()
  const previous = await api.create('previous')
  const next = await api.create('next')
  const child = await api.create('child', { parentCompanyId: previous.id })
  await expectList(api, previous.id, [child])
  await expectList(api, next.id, [])
  const moved = await status(await api.put(child.id, { parentCompanyId: next.id }), 200)
  await expectList(api, previous.id, [])
  await expectList(api, next.id, [child])
  await undoOk(api.request, api.actor.token, expectOperation(moved, 'move').undoToken, 'move')
  await expectList(api, previous.id, [child])
  await expectList(api, next.id, [])
})

test('HIER-008 ordered ancestors, inactive parent and children paged by creation time then id', async ({ api }) => {
  const root = await api.create('root')
  const parent = await api.create('parent', { parentCompanyId: root.id, isActive: false })
  const target = await api.create('target', { parentCompanyId: parent.id })
  const children: Company[] = []
  for (let index = 0; index < 3; index++) children.push(await api.create(`child-${index}`, { parentCompanyId: target.id }))
  await withClient(async (client) => {
    await client.query('update customer_entities set created_at = $1 where id = any($2::uuid[])', ['2000-01-01T00:00:00Z', [children[1].id, children[2].id]])
  })
  const ordered = [...children.slice(1).sort((left, right) => left.id.localeCompare(right.id)), children[0]]
  for (const [page, expectedChildren] of [[1, ordered.slice(0, 2)], [2, ordered.slice(2)]] as const) {
    const tree = await api.tree(target.id, { page: String(page), pageSize: '2' })
    expect(tree).toMatchObject({ company: target, page, pageSize: 2, total: 3, parent: { ...parent, isActive: false } })
    expect(tree.ancestors).toMatchObject([root, parent])
    expect(tree.ancestors.at(-1)).toEqual(tree.parent)
    expect(tree.children).toMatchObject(expectedChildren)
  }
})

test('HIER-009 inaccessible companies are indistinguishable from missing ones and the view guard applies', async ({ api, accounts, otherScopes }) => {
  const own = await api.create('own')
  const unknown = await json(await api.send('GET', `${companiesPath}/${randomUUID()}/hierarchy`), 404)
  for (const scope of [otherScopes.sibling, otherScopes.foreign]) {
    const other = await api.create('other', {}, scope)
    expect((await api.detail(other.id, scope)).company).toMatchObject({ ...other, tenantId: scope.tenantId, organizationId: scope.organizationId })
    expect(await json(await api.send('GET', `${companiesPath}/${other.id}/hierarchy`), 404)).toEqual(unknown)
  }
  await status(await api.send('GET', `${companiesPath}/${own.id}/hierarchy`, accounts.noView), 403)
  await status(await api.send('GET', `${companiesPath}/${own.id}/hierarchy?pageSize=101`), 400)
})

test('HIER-010 deleting a parent names its dependent children until the edge is cleared', async ({ api }) => {
  const parent = await api.create('parent')
  const child = await api.create('child', { parentCompanyId: parent.id })
  await expectDependents(await api.remove(parent.id))
  await status(await api.put(child.id, { parentCompanyId: null }), 200)
  await status(await api.remove(parent.id), 200)
  expect((await api.detail(child.id)).parentCompanyId).toBeNull()
})

test('HIER-011 opposing reparent requests cannot commit a cycle', async ({ api }) => {
  const first = await api.create('first')
  const second = await api.create('second')
  const [forward, reverse] = await race(api,
    { method: 'PUT', data: { id: first.id, parentCompanyId: second.id } },
    { method: 'PUT', data: { id: second.id, parentCompanyId: first.id } },
  )
  expect([forward.status(), reverse.status()].sort()).toEqual([200, 409])
  const forwardWon = forward.status() === 200
  await hierarchyConflict(forwardWon ? reverse : forward, /cycle/i)
  const states = await Promise.all([api.tree(first.id), api.tree(second.id)])
  expect(states.map((tree) => tree.parent?.id ?? null)).toEqual(forwardWon ? [second.id, null] : [null, first.id])
})

test('HIER-012 deleting a parent and attaching a child to it are serialized', async ({ api }) => {
  const parent = await api.create('parent')
  const childName = `HIER child ${randomUUID()}`
  const [removal, attach] = await race(api,
    { method: 'DELETE', data: { id: parent.id } },
    { method: 'POST', data: { displayName: childName, parentCompanyId: parent.id } },
  )
  if (removal.status() === 200) {
    await fieldError(attach, /parent company not found/i, 404)
    await status(await api.send('GET', `${companiesPath}/${parent.id}`), 404)
    return
  }
  await expectDependents(removal)
  expect(attach.status()).toBe(201)
  expect((await api.tree(parent.id)).children).toMatchObject([{ displayName: childName }])
})

test('HIER-013 a hierarchy write that cannot get the organization lock in time returns a retryable conflict', async ({ api }) => {
  const parent = await api.create('parent')
  const child = await api.create('child')
  const before = await api.detail(child.id)
  await withClient(async (holder) => {
    const key = lockKey(api.actor)
    await holder.query('select pg_advisory_lock(hashtextextended($1, 0))', [key])
    try {
      await hierarchyConflict(await api.put(child.id, { parentCompanyId: parent.id }), /in progress/i)
    } finally {
      await holder.query('select pg_advisory_unlock(hashtextextended($1, 0))', [key])
    }
  })
  expect(await api.detail(child.id)).toMatchObject({ parentCompanyId: null, company: { updatedAt: before.company.updatedAt } })
  await status(await api.put(child.id, { parentCompanyId: parent.id }), 200)
})

test('HIER-014 undo restores the previous parent and redo reapplies the change', async ({ api }) => {
  skipIfUndoTestsDisabled()
  const previous = await api.create('previous')
  const next = await api.create('next')
  const child = await api.create('child', { parentCompanyId: previous.id })
  const move = await status(await api.put(child.id, { parentCompanyId: next.id }), 200)
  const logId = await undoOk(api.request, api.actor.token, expectOperation(move, 'move').undoToken, 'move')
  expect((await api.detail(child.id)).parentCompanyId).toBe(previous.id)
  await redoOk(api.request, api.actor.token, logId, 'move')
  expect((await api.detail(child.id)).parentCompanyId).toBe(next.id)
})

test('HIER-014 undo rejects a newly introduced cycle without restoring any scalars', async ({ api, accounts }) => {
  skipIfUndoTestsDisabled()
  const previous = await api.create('previous')
  const next = await api.create('next')
  const child = await api.create('child', { parentCompanyId: previous.id })
  const move = await status(await api.put(child.id, { parentCompanyId: next.id, displayName: 'Moved' }), 200)
  await status(await api.put(previous.id, { parentCompanyId: child.id }, accounts.secondary), 200)
  const before = await api.detail(child.id)
  await hierarchyConflict(await undoByToken(api.request, api.actor.token, expectOperation(move, 'move').undoToken), /cycle/i)
  expect(await api.detail(child.id)).toMatchObject({ company: before.company, parentCompanyId: next.id })
  expect((await api.detail(previous.id)).parentCompanyId).toBe(child.id)
})

for (const restoreParent of [true, false]) {
  test(`HIER-015 undo child deletion ${restoreParent ? 'restores the parent link' : 'is refused while the parent is deleted'}`, async ({ api, accounts }) => {
    skipIfUndoTestsDisabled()
    const parent = await api.create('parent')
    const child = await api.create('child', { parentCompanyId: parent.id })
    const childDelete = await status(await api.remove(child.id), 200)
    const parentDelete = await status(await api.remove(parent.id, accounts.secondary), 200)
    const childUndoToken = expectOperation(childDelete, 'delete child').undoToken
    if (!restoreParent) {
      await hierarchyConflict(await undoByToken(api.request, api.actor.token, childUndoToken), /parent company not found/i)
      await status(await api.send('GET', `${companiesPath}/${child.id}`), 404)
      return
    }
    await undoOk(api.request, accounts.secondary.token, expectOperation(parentDelete, 'delete parent').undoToken, 'delete parent')
    await undoOk(api.request, api.actor.token, childUndoToken, 'delete child')
    expect(await api.detail(child.id)).toMatchObject({ company: child, parentCompanyId: parent.id, parentCompany: parent })
  })
}

test('HIER-015 create undo refuses to delete a parent after another actor attaches a child', async ({ api, accounts }) => {
  skipIfUndoTestsDisabled()
  const child = await api.create('child')
  const create = await api.mutate({ method: 'POST', data: { displayName: `Parent ${randomUUID()}` } })
  const { id } = await json<{ id: string }>(create, 201)
  await status(await api.put(child.id, { parentCompanyId: id }, accounts.secondary), 200)
  await expectDependents(await undoByToken(api.request, api.actor.token, expectOperation(create, 'create parent').undoToken))
  expect((await api.detail(id)).company.id).toBe(id)
  expect((await api.detail(child.id)).parentCompanyId).toBe(id)
})

test('HIER-017 a view-only actor can read the hierarchy and cannot create or change a parent', async ({ api, accounts }) => {
  const parent = await api.create('parent')
  const child = await api.create('child')
  await status(await api.send('GET', `${companiesPath}/${child.id}/hierarchy`, accounts.viewer), 200)
  await status(await api.mutate({ method: 'POST', data: { displayName: 'Forbidden', parentCompanyId: parent.id } }, accounts.viewer), 403)
  await status(await api.put(child.id, { parentCompanyId: parent.id }, accounts.viewer), 403)
  expect((await api.detail(child.id)).parentCompanyId).toBeNull()
})


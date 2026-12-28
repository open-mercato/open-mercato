import { randomUUID } from 'node:crypto'
import { expect, test as base, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { createApiKeyFixture } from '@open-mercato/core/helpers/integration/apiKeysFixtures'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { createInteractionFixture, expectInteractionRecency } from '@open-mercato/core/helpers/integration/interactionFixtures'
import { createMinimalRoleUser, createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

const collections = ['people', 'companies', 'deals'] as const
const detailKeys = { people: 'person', companies: 'company', deals: 'deal' } as const
const interactions = '/api/customers/interactions'
const first = '2025-01-01T10:00:00.000Z'
const second = '2025-01-02T10:00:00.000Z'
const third = '2025-01-03T10:00:00.000Z'
const fourth = '2025-01-04T10:00:00.000Z'
const later = '2025-02-01T10:00:00.000Z'
type Collection = typeof collections[number]
type Session = { token: string; headers?: Record<string, string> }
type Interaction = Parameters<typeof createInteractionFixture>[2]
type Cleanup = () => Promise<void>

function link(collection: Collection, id: string) {
  return collection === 'deals' ? { dealId: id } : { entityId: id }
}

function parentPayload(collection: Collection, name: string) {
  if (collection === 'deals') return { title: name }
  if (collection === 'companies') return { displayName: name }
  return { firstName: 'Recency', lastName: name, displayName: `Recency ${name}` }
}

function fixtures(request: APIRequestContext, admin: Session, cleanup: Cleanup[]) {
  function track(path: string, id: string, session: Session) {
    cleanup.push(() => deleteGeneralEntityIfExists(request, session.token, path, id, { headers: session.headers }))
    return id
  }

  async function parent(collection: Collection, session = admin, fields: Record<string, unknown> = {}) {
    const path = `/api/customers/${collection}`
    const response = await apiRequest(request, 'POST', path, {
      ...session, data: { ...parentPayload(collection, randomUUID()), ...fields },
    })
    expect(response.status(), `POST ${path}`).toBe(201)
    const body = await readJsonSafe<{ id: string; ignoredFields?: { key: string }[] }>(response)
    const id = track(path, expectId(body?.id, `New ${collection} id`), session)
    return { id, ignoredFields: body?.ignoredFields }
  }

  async function interaction(input: Interaction, session = admin) {
    const id = await createInteractionFixture(request, session.token, input, session.headers)
    return track(interactions, id, session)
  }

  async function viewer(
    tenantId: string,
    organizationId: string,
    grants: Array<{ features: string[]; organizations: string[] | null }>,
  ): Promise<Session> {
    const superadmin = await getAuthToken(request, 'superadmin')
    const roles: string[] = []
    for (const grant of grants) {
      const roleId = await createRoleFixture(request, superadmin, { tenantId, name: `recency-${randomUUID()}` })
      cleanup.push(() => deleteRoleIfExists(request, superadmin, roleId))
      await setRoleAclFeatures(request, superadmin, { roleId, ...grant })
      roles.push(roleId)
    }
    const email = `recency-${randomUUID()}@example.test`
    const password = `Qa1!${randomUUID()}`
    const userId = await createUserFixture(request, superadmin, { organizationId, email, password, roles })
    cleanup.push(() => deleteUserIfExists(request, superadmin, userId))
    const token = await getAuthToken(request, email, password)
    expect(getTokenScope(token)).toMatchObject({ organizationId, tenantId, userId })
    return { token, headers: { Cookie: `om_selected_org=${organizationId}` } }
  }

  return { admin, cleanup, parent, interaction, viewer, track }
}

const test = base.extend<{ records: ReturnType<typeof fixtures> }>({
  records: async ({ request }, provideFixture) => {
    const cleanup: Cleanup[] = []
    const admin = { token: await getAuthToken(request, 'admin') }
    try {
      await provideFixture(fixtures(request, admin, cleanup))
    } finally {
      for (const remove of cleanup.reverse()) await remove()
    }
  },
})

async function get(request: APIRequestContext, session: Session, path: string, status = 200) {
  const response = await apiRequest(request, 'GET', path, session)
  const cache = response.headers()['x-om-cache']
  if (cache) test.info().annotations.push({ type: 'x-om-cache', description: `${path} ${cache}` })
  expect(response.status(), `GET ${path}`).toBe(status)
  return response
}

async function expectDetail(
  request: APIRequestContext,
  session: Session,
  collection: Collection,
  id: string,
  expected: string | null,
) {
  const response = await get(request, session, `/api/customers/${collection}/${id}`)
  expect(await readJsonSafe(response)).toMatchObject({ [detailKeys[collection]]: { id, lastContactedAt: expected } })
}

async function expectHidden(request: APIRequestContext, session: Session, collection: Collection, id: string) {
  const path = `/api/customers/${collection}`
  await get(request, session, `${path}/${id}`, 404)
  expect(await readJsonSafe(await get(request, session, `${path}?ids=${id}`))).toMatchObject({ items: [], total: 0 })
  expect(await readJsonSafe(await get(request, session, `${path}?ids=${id}&format=json`))).toEqual([])
  expect(await (await get(request, session, `${path}?ids=${id}&format=csv`)).text()).not.toContain(id)
}

for (const collection of collections) {
  const path = `/api/customers/${collection}`
  test.describe(`TC-CRM-7700: ${collection} last contacted`, () => {
    test('counts completed calls, emails and meetings, including legacy status and ties', async ({ request, records }) => {
      const { id } = await records.parent(collection)
      const association = link(collection, id)
      const entityId = collection === 'deals' ? (await records.parent('people')).id : id
      for (const [interactionType, status, occurredAt] of [
        ['call', 'done', first],
        ['email', 'done', second],
        ['meeting', 'done', third],
        ['call', 'completed', fourth],
        ['meeting', 'done', fourth],
      ]) {
        await records.interaction({ ...association, entityId, interactionType, status, occurredAt })
        await expectDetail(request, records.admin, collection, id, occurredAt)
      }
      await expectInteractionRecency(request, records.admin, collection, { [id]: fourth }, { repeatList: true })
      const xml = await get(request, records.admin, `${path}?ids=${id}&format=xml`)
      expect(await xml.text()).toContain(`<last_contacted_at>${fourth}</last_contacted_at>`)
      const markdown = await get(request, records.admin, `${path}?ids=${id}&format=markdown`)
      const [heading, , row] = (await markdown.text()).split('\n')
      const index = heading.split('|').map((cell) => cell.trim()).indexOf('Last Contacted At')
      expect(index).toBeGreaterThan(0)
      expect(row.split('|')[index].trim()).toBe(fourth)
    })

    test('ignores noncontacts, unfinished statuses, missing and future times, and deleted interactions', async ({ request, records }) => {
      const { id } = await records.parent(collection)
      const association = link(collection, id)
      const call = { ...association, interactionType: 'call', status: 'done', occurredAt: later }
      for (const status of ['planned', 'canceled', 'waiting_for_review']) {
        await records.interaction({ ...call, status })
      }
      for (const interactionType of ['note', 'task']) {
        await records.interaction({ ...call, interactionType })
      }
      await records.interaction({ ...call, occurredAt: null, scheduledAt: later })
      await records.interaction({ ...call, occurredAt: new Date(Date.now() + 86_400_000).toISOString() })
      await expectDetail(request, records.admin, collection, id, null)

      await records.interaction({ ...call, occurredAt: first })
      const deleted = await records.interaction(call)
      await expectDetail(request, records.admin, collection, id, later)
      const removed = await apiRequest(request, 'DELETE', `${interactions}?id=${deleted}`, records.admin)
      expect(removed.status()).toBe(200)
      await expectInteractionRecency(request, records.admin, collection, { [id]: first })
    })

    test('preserves sorted page boundaries, counts and empty contacts', async ({ request, records }) => {
      const ids: string[] = []
      for (const name of ['Alpha', 'Bravo', 'Charlie']) {
        const { id } = await records.parent(collection, records.admin, parentPayload(collection, `${name} ${randomUUID()}`))
        ids.push(id)
      }
      await records.interaction({ ...link(collection, ids[1]), interactionType: 'call', status: 'done', occurredAt: later })
      const sortField = collection === 'deals' ? 'title' : 'name'
      const query = `${path}?ids=${ids.join(',')}&sortField=${sortField}&sortDir=asc&pageSize=2`
      const rows = ids.map((id, index) => ({ id, last_contacted_at: index === 1 ? later : null }))
      for (const page of [1, 2]) {
        const response = await get(request, records.admin, `${query}&page=${page}`)
        expect(await readJsonSafe(response)).toMatchObject({
          items: rows.slice((page - 1) * 2, page * 2), page, pageSize: 2, total: 3, totalPages: 2,
        })
      }
    })

    test('keeps the parent readable and omits the key unless the role or API key grants interaction access', async ({ request, records }) => {
      const { id } = await records.parent(collection)
      await records.interaction({ ...link(collection, id), interactionType: 'call', status: 'done', occurredAt: first })
      for (const allowed of [false, true]) {
        const viewer = await createMinimalRoleUser(request, {
          label: `recency-${collection}-${allowed}`,
          features: allowed ? ['customers.*'] : [`customers.${collection}.view`],
        })
        records.cleanup.push(viewer.cleanup)
        const expected = { [id]: allowed ? first : undefined }
        await expectInteractionRecency(request, { token: viewer.token }, collection, expected)
        const apiKey = await createApiKeyFixture(request, records.admin.token, `Recency ${randomUUID()}`, [viewer.roleId])
        records.track('/api/api_keys/keys', apiKey.id, records.admin)
        await withCredentialIsolatedRequest((isolated) =>
          expectInteractionRecency(isolated, { apiKey: apiKey.secret }, collection, expected))
      }
    })

    test('checks interaction access per organization on selected and all-organization reads', async ({ request, records }) => {
      const writer = await createMultiOrgAdmin(request, { label: 'recency-writer', features: ['customers.*'] })
      records.cleanup.push(writer.cleanup)
      const otherOrgId = expectId(writer.otherOrgId, 'Expected a separate organization')
      const selected = { token: writer.token, headers: writer.selectedOrgHeaders }
      const home = { token: writer.token, headers: { Cookie: `om_selected_org=${writer.homeOrgId}` } }
      const denied = await records.parent(collection, home)
      const empty = await records.parent(collection, selected)
      const populated = await records.parent(collection, selected)
      await records.interaction({ ...link(collection, denied.id), interactionType: 'meeting', status: 'done', occurredAt: later }, home)
      await records.interaction({ ...link(collection, populated.id), interactionType: 'meeting', status: 'done', occurredAt: first }, selected)
      await expectInteractionRecency(request, selected, collection, { [empty.id]: null, [populated.id]: first })
      await expectHidden(request, home, collection, populated.id)
      await expectHidden(request, selected, collection, denied.id)

      const viewer = await records.viewer(writer.tenantId, writer.homeOrgId, [
        { features: [`customers.${collection}.view`], organizations: null },
        { features: ['customers.interactions.view'], organizations: [otherOrgId] },
      ])
      const all = { token: viewer.token, headers: { Cookie: 'om_selected_org=__all__' } }
      await expectInteractionRecency(request, all, collection, {
        [denied.id]: undefined, [empty.id]: null, [populated.id]: first,
      })
      await expectInteractionRecency(request, { token: viewer.token, headers: writer.selectedOrgHeaders }, collection, {
        [empty.id]: null, [populated.id]: first,
      })
    })

    test('accepts both read-only spellings on create and update without applying either', async ({ request, records }) => {
      const fields = { lastContactedAt: later, last_contacted_at: later }
      const created = await records.parent(collection, records.admin, fields)
      const { id } = created
      await expectDetail(request, records.admin, collection, id, null)
      await records.interaction({ ...link(collection, id), interactionType: 'call', status: 'done', occurredAt: first })
      await expectDetail(request, records.admin, collection, id, first)
      const update = await apiRequest(request, 'PUT', path, {
        ...records.admin, data: { id, description: 'Updated recency fixture', ...fields },
      })
      expect(update.status()).toBe(200)
      const updated = await readJsonSafe<{ ignoredFields?: { key: string }[] }>(update)
      if (collection === 'deals') {
        for (const result of [created, updated]) {
          expect(result?.ignoredFields?.map(({ key }) => key)).toEqual(expect.arrayContaining(Object.keys(fields)))
        }
      }
      await expectInteractionRecency(request, records.admin, collection, { [id]: first })
    })

    test('rejects recency sort and filter keys with translated errors', async ({ request, records }) => {
      const session = { ...records.admin, headers: { Cookie: 'locale=en' } }
      const sorts = ['sortField=lastContactedAt', 'sort=last_contacted_at', 'sort=name&sort=lastContactedAt']
      const filters = [
        'lastContactedAt=1', 'last_contacted_at=1', 'lastContactedAtFrom=1', 'lastContactedAtTo=1',
        'last_contacted_at_from=1', 'last_contacted_at_to=1', 'filter[0][field]=last_contacted_at',
        'filter[v]=2&filter[root][children][0][field]=lastContactedAt',
      ]
      for (const query of sorts) {
        const response = await get(request, session, `${path}?${query}`, 400)
        expect(await readJsonSafe(response)).toEqual({ error: 'Sorting by last contact date is not supported.' })
      }
      for (const query of filters) {
        const response = await get(request, session, `${path}?${query}`, 400)
        expect(await readJsonSafe(response)).toEqual({ error: 'Filtering by last contact date is not supported.' })
      }
      const polish = { ...records.admin, headers: { Cookie: 'locale=pl' } }
      const sort = await get(request, polish, `${path}?sortField=last_contacted_at`, 400)
      const filter = await get(request, polish, `${path}?lastContactedAt=1`, 400)
      expect(await readJsonSafe(sort)).toEqual({ error: 'Sortowanie według daty ostatniego kontaktu nie jest obsługiwane.' })
      expect(await readJsonSafe(filter)).toEqual({ error: 'Filtrowanie według daty ostatniego kontaktu nie jest obsługiwane.' })
    })
  })
}

test('TC-CRM-7700: callers in another tenant cannot read the parent or its contact through any route', async ({ request, records }) => {
  const superadmin = { token: await getAuthToken(request, 'superadmin') }
  const created = await apiRequest(request, 'POST', '/api/directory/tenants', {
    ...superadmin, data: { name: `Recency ${randomUUID()}` },
  })
  expect(created.status()).toBe(201)
  const tenantId = records.track('/api/directory/tenants', expectId(
    (await readJsonSafe<{ id: string }>(created))?.id, 'Expected a separate tenant',
  ), superadmin)
  expect(tenantId).not.toBe(getTokenScope(records.admin.token).tenantId)
  const organizationId = await createOrganizationFixture(request, superadmin.token, { tenantId, name: `Recency ${randomUUID()}` })
  records.cleanup.push(() => deleteOrganizationIfExists(request, superadmin.token, organizationId))
  const foreign = await records.viewer(tenantId, organizationId, [{ features: ['customers.*'], organizations: [organizationId] }])
  for (const collection of collections) {
    const { id } = await records.parent(collection)
    await records.interaction({ ...link(collection, id), interactionType: 'call', status: 'done', occurredAt: first })
    await expectDetail(request, records.admin, collection, id, first)
    await expectHidden(request, foreign, collection, id)
  }
})

test('TC-CRM-7700: an associated person or company counts only direct contacts, and a deal counts only its own', async ({ request, records }) => {
  const person = await records.parent('people')
  const company = await records.parent('companies')
  const deal = await records.parent('deals', records.admin, { personIds: [person.id], companyIds: [company.id] })
  await records.interaction({ dealId: deal.id, interactionType: 'call', status: 'done', occurredAt: first })
  await expectDetail(request, records.admin, 'people', person.id, null)
  await expectDetail(request, records.admin, 'companies', company.id, null)
  await records.interaction({ entityId: person.id, interactionType: 'email', status: 'done', occurredAt: second })
  await records.interaction({ entityId: company.id, interactionType: 'meeting', status: 'done', occurredAt: third })
  await expectInteractionRecency(request, records.admin, 'deals', { [deal.id]: first })
  await expectInteractionRecency(request, records.admin, 'people', { [person.id]: second })
  await expectInteractionRecency(request, records.admin, 'companies', { [company.id]: third })
})

test('TC-CRM-7700: complete, cancel, retime and relink refresh only the directly affected parents', async ({ request, records }) => {
  const person = await records.parent('people')
  const company = await records.parent('companies')
  const original = await records.parent('deals')
  const replacement = await records.parent('deals')
  const id = await records.interaction({
    entityId: person.id, dealId: original.id, interactionType: 'call', status: 'planned', occurredAt: null,
  })
  const check = async (personAt: string | null, companyAt: string | null, originalAt: string | null, replacementAt: string | null) => {
    await Promise.all([
      expectDetail(request, records.admin, 'people', person.id, personAt),
      expectDetail(request, records.admin, 'companies', company.id, companyAt),
      expectDetail(request, records.admin, 'deals', original.id, originalAt),
      expectDetail(request, records.admin, 'deals', replacement.id, replacementAt),
    ])
  }
  const change = async (action: 'complete' | 'cancel' | 'update', fields: Record<string, string> = {}) => {
    const path = action === 'update' ? interactions : `${interactions}/${action}`
    const response = await apiRequest(request, action === 'update' ? 'PUT' : 'POST', path, {
      ...records.admin, data: { id, ...fields },
    })
    expect(response.status(), action).toBe(200)
  }
  await check(null, null, null, null)
  await change('complete', { occurredAt: first })
  await check(first, null, first, null)
  await change('cancel')
  await check(null, null, null, null)
  await change('complete', { occurredAt: first })
  await change('update', { occurredAt: second })
  await check(second, null, second, null)
  await change('update', { entityId: company.id })
  await check(null, second, second, null)
  await change('update', { dealId: replacement.id })
  await check(null, second, null, second)
})

test('TC-CRM-7700: legacy activity writes count once the bridge marks them done', async ({ request, records }) => {
  const activities = '/api/customers/activities'
  const person = await records.parent('people')
  const deal = await records.parent('deals')
  const write = async (method: 'POST' | 'PUT', data: Record<string, unknown>) => {
    const response = await apiRequest(request, method, activities, { ...records.admin, data })
    test.skip(response.status() === 410, 'The legacy activity adapter is disabled for this tenant')
    expect(response.status(), `${method} ${activities}`).toBe(method === 'POST' ? 201 : 200)
    return readJsonSafe<{ id?: string }>(response)
  }
  const create = async (fields: Record<string, unknown>) => {
    const body = await write('POST', { entityId: person.id, dealId: deal.id, activityType: 'call', ...fields })
    return records.track(interactions, expectId(body?.id, 'Bridged activity id'), records.admin)
  }
  const check = async (expected: string | null) => {
    await expectInteractionRecency(request, records.admin, 'people', { [person.id]: expected })
    await expectInteractionRecency(request, records.admin, 'deals', { [deal.id]: expected })
  }
  await create({ occurredAt: first })
  await check(first)
  const planned = await create({ activityType: 'meeting' })
  await check(first)
  await write('PUT', { id: planned, occurredAt: second })
  await check(second)
  await write('PUT', { id: planned, occurredAt: null })
  await check(first)
  await create({ activityType: 'note', occurredAt: third })
  await check(first)
})

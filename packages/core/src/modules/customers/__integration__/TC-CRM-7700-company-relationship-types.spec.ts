import { randomUUID } from 'node:crypto'
import { expect, test as base, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture, createUserFixture, deleteOrganizationIfExists, deleteUserIfExists, setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { expectOperation, redoOk, skipIfUndoTestsDisabled, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'
import { OPTIMISTIC_LOCK_CONFLICT_CODE, OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { serializeTree } from '@open-mercato/shared/lib/query/advanced-filter'
import type { FilterGroup, FilterRule } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { relationshipTypeFixtures } from './helpers/companyRelationshipTypeFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'auth', 'directory', 'audit_logs'] }

const companiesPath = '/api/customers/companies'
const dictionaryPath = '/api/customers/dictionaries/company_relationship_types'
const legacyKind = 'company-relationship-types'
const legacyDictionaryPath = `/api/customers/dictionaries/${legacyKind}`
const kindSettingsPath = '/api/customers/dictionaries/kind-settings'
const upgradeActionsPath = '/api/upgrade_actions/actions'
type Fixtures = ReturnType<typeof relationshipTypeFixtures>

const test = base.extend<{ token: string; fixtures: Fixtures }>({
  token: async ({}, run) => {
    await run(await withCredentialIsolatedRequest((login) => getAuthToken(login, 'admin')))
  },
  fixtures: async ({ request, token }, run) => {
    const fixtures = relationshipTypeFixtures(request, token)
    try {
      await run(fixtures)
    } finally {
      await fixtures.cleanup()
    }
  },
})

async function postCompany(request: APIRequestContext, token: string, fixtures: Fixtures, relationshipType: string[] | null) {
  const response = await apiRequest(request, 'POST', companiesPath, {
    token, data: { displayName: `Company types ${randomUUID()}`, relationshipType }, retryTransport: false,
  })
  if (response.ok()) {
    const body = await readJsonSafe<{ id: string }>(response)
    fixtures.trackCompany(expectId(body?.id, 'Company creation should return an entity ID'))
  }
  return response
}

function updateCompany(
  request: APIRequestContext, token: string, id: string, fields: Record<string, unknown>, version?: string,
) {
  return apiRequest(request, 'PUT', companiesPath, {
    token, data: { id, ...fields }, retryTransport: false,
    headers: version ? { [OPTIMISTIC_LOCK_HEADER_NAME]: version } : undefined,
  })
}

async function expectStatus(response: APIResponse, status: number) {
  expect(response.status(), await response.text()).toBe(status)
}

async function expectFieldError(response: APIResponse, field: 'relationshipType' | 'value') {
  await expectStatus(response, 400)
  expect(await readJsonSafe(response)).toMatchObject({ fieldErrors: { [field]: expect.stringMatching(/\S/) } })
}

test('TC-CRM-7700 creates classified and unclassified companies, preserves omitted types and clears an explicit empty array', async ({ request, token, fixtures }) => {
  const marker = randomUUID()
  const strategic = await fixtures.createOption(`Strategic Partner ${marker}`, 'Strategic partner')
  const account = await fixtures.createOption(`Account ${marker}`)
  const expected = [account.value.toLowerCase(), strategic.value.toLowerCase()]
  const id = await fixtures.createCompany(`Classified ${marker}`, [
    `  ${strategic.value.toUpperCase()}  `, account.value, strategic.value,
  ])
  expect((await fixtures.company(id)).relationshipType).toEqual(expected)

  const omitted = await fixtures.createCompany(`Omitted ${marker}`)
  const empty = await fixtures.createCompany(`Empty ${marker}`, [])
  for (const companyId of [omitted, empty]) {
    expect((await fixtures.company(companyId)).relationshipType).toEqual([])
  }

  await expectStatus(await updateCompany(request, token, id, { displayName: `Renamed ${marker}` }), 200)
  expect((await fixtures.company(id)).relationshipType).toEqual(expected)
  await expectStatus(await updateCompany(request, token, id, { relationshipType: [] }), 200)
  expect((await fixtures.company(id)).relationshipType).toEqual([])
})

test('TC-CRM-7700 rejects null and unknown tokens on create and update and leaves the saved selection intact', async ({ request, token, fixtures }) => {
  const option = await fixtures.createOption(`Valid ${randomUUID()}`)
  const id = await fixtures.createCompany(`Validation ${randomUUID()}`, [option.token])
  const before = await fixtures.company(id)
  const unknown = `unknown-${randomUUID()}`
  for (const write of [
    (relationshipType: string[] | null) => postCompany(request, token, fixtures, relationshipType),
    (relationshipType: string[] | null) => updateCompany(request, token, id, { relationshipType }),
  ]) {
    const invalidShape = await write(null)
    await expectStatus(invalidShape, 400)
    expect(await readJsonSafe(invalidShape)).toMatchObject({
      details: expect.arrayContaining([expect.objectContaining({ path: ['relationshipType'] })]),
    })
    await expectFieldError(await write([option.token, unknown]), 'relationshipType')
  }
  expect(await fixtures.company(id)).toMatchObject({ relationshipType: [option.token], updatedAt: before.updatedAt })
})

test('TC-CRM-7700 lists and assigns an inherited dictionary option to a child organization company', async ({ request, token, fixtures }) => {
  const parent = getTokenContext(token)
  const option = await fixtures.createOption(`Inherited ${randomUUID()}`)
  const root = await withCredentialIsolatedRequest((login) => getAuthToken(login, 'superadmin'))
  const organizationId = await createOrganizationFixture(request, root, {
    name: `Company types child ${randomUUID()}`, tenantId: parent.tenantId, parentId: parent.organizationId,
  })
  const child = relationshipTypeFixtures(request, root, { tenantId: parent.tenantId, organizationId })
  try {
    const options = await apiRequest(request, 'GET', `${dictionaryPath}?labels=base`, {
      token: root, headers: { Cookie: `om_selected_tenant=${parent.tenantId}; om_selected_org=${organizationId}` },
    })
    await expectStatus(options, 200)
    expect(await readJsonSafe(options)).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({
        id: option.id, value: option.value, organizationId: parent.organizationId, isInherited: true,
      })]),
    })
    const id = await child.createCompany(`Inherited company ${randomUUID()}`, [option.value])
    expect(await child.company(id)).toMatchObject({ organizationId, relationshipType: [option.token] })
  } finally {
    try {
      await child.cleanup()
    } finally {
      await deleteOrganizationIfExists(request, root, organizationId)
    }
  }
})

test('TC-CRM-7700 keeps dictionary tokens immutable and lets a company retain or remove a retired option', async ({ request, token, fixtures }) => {
  const option = await fixtures.createOption(`Retired ${randomUUID()}`, 'Original label')
  const active = await fixtures.createOption(`Active ${randomUUID()}`)
  const id = await fixtures.createCompany(`Retained ${randomUUID()}`, [option.token])
  const path = `${dictionaryPath}/${option.id}`
  await expectFieldError(await apiRequest(request, 'PATCH', path, {
    token, data: { value: `replacement-${randomUUID()}` },
  }), 'value')
  const renamed = await apiRequest(request, 'PATCH', path, { token, data: { label: 'Updated label' } })
  await expectStatus(renamed, 200)
  expect(await readJsonSafe(renamed)).toMatchObject({ id: option.id, value: option.value, label: 'Updated label' })
  const options = await apiRequest(request, 'GET', `${dictionaryPath}?labels=base`, { token })
  await expectStatus(options, 200)
  expect(await readJsonSafe(options)).toMatchObject({
    items: expect.arrayContaining([expect.objectContaining({ id: option.id, value: option.value, label: 'Updated label' })]),
  })
  await expectStatus(await apiRequest(request, 'DELETE', path, { token }), 200)
  const stored = (await fixtures.company(id)).relationshipType
  expect(stored).toEqual([option.token])
  await expectStatus(await updateCompany(request, token, id, { relationshipType: [...stored, active.token] }), 200)
  expect((await fixtures.company(id)).relationshipType).toEqual([active.token, option.token])
  await expectStatus(await updateCompany(request, token, id, { relationshipType: [active.token] }), 200)
  expect((await fixtures.company(id)).relationshipType).toEqual([active.token])
  await expectFieldError(await updateCompany(request, token, id, { relationshipType: [option.token] }), 'relationshipType')
  expect((await fixtures.company(id)).relationshipType).toEqual([active.token])
})

test('TC-CRM-7700 accepts 32 distinct options and rejects 33 valid options on create and update', async ({ request, token, fixtures }) => {
  const marker = randomUUID()
  const tokens = Array.from({ length: 33 }, (_, index) => `limit-${marker}-${String(index).padStart(2, '0')}`)
  for (let start = 0; start < tokens.length; start += 4) {
    const results = await Promise.allSettled(tokens.slice(start, start + 4).map((value) => fixtures.createOption(value)))
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason
    }
  }
  const allowed = tokens.slice(0, 32)
  const id = await fixtures.createCompany(`At the limit ${marker}`, allowed)
  expect((await fixtures.company(id)).relationshipType).toEqual(allowed)
  for (const response of [
    await postCompany(request, token, fixtures, tokens),
    await updateCompany(request, token, id, { relationshipType: tokens }),
  ]) {
    await expectStatus(response, 400)
    expect(await readJsonSafe(response)).toMatchObject({
      details: expect.arrayContaining([expect.objectContaining({ path: ['relationshipType'], message: expect.stringMatching(/32/) })]),
    })
  }
  expect((await fixtures.company(id)).relationshipType).toEqual(allowed)
})

test('TC-CRM-7700 rejects stale versions and persists exactly one of two simultaneous company-type edits', async ({ request, token, fixtures }) => {
  const first = await fixtures.createOption(`First ${randomUUID()}`)
  const second = await fixtures.createOption(`Second ${randomUUID()}`)
  const id = await fixtures.createCompany(`Concurrent ${randomUUID()}`)
  const initial = await fixtures.company(id)
  await expectStatus(await updateCompany(request, token, id, { relationshipType: [first.token] }, initial.updatedAt), 200)
  const saved = await fixtures.company(id)
  expect(saved.relationshipType).toEqual([first.token])
  expect(Date.parse(saved.updatedAt)).toBeGreaterThan(Date.parse(initial.updatedAt))
  const stale = await updateCompany(request, token, id, { relationshipType: [] }, initial.updatedAt)
  await expectStatus(stale, 409)
  expect(await readJsonSafe(stale)).toMatchObject({ code: OPTIMISTIC_LOCK_CONFLICT_CODE })
  expect(await fixtures.company(id)).toMatchObject({ relationshipType: [first.token], updatedAt: saved.updatedAt })

  const selections = [[second.token], [first.token, second.token]]
  const responses = await Promise.all(selections.map((relationshipType) =>
    updateCompany(request, token, id, { relationshipType }, saved.updatedAt),
  ))
  expect(responses.map((response) => response.status()).sort()).toEqual([200, 409])
  const winner = responses.findIndex((response) => response.status() === 200)
  const conflict = responses.find((response) => response.status() === 409)!
  expect(await readJsonSafe(conflict)).toMatchObject({ code: OPTIMISTIC_LOCK_CONFLICT_CODE })
  const persisted = await fixtures.company(id)
  expect(persisted.relationshipType).toEqual(selections[winner])
  expect(Date.parse(persisted.updatedAt)).toBeGreaterThan(Date.parse(saved.updatedAt))
})

test('TC-CRM-7700 undoes and redoes classified company creation, replacement of types and deletion', async ({ request, token, fixtures }) => {
  skipIfUndoTestsDisabled()
  const original = await fixtures.createOption(`Original ${randomUUID()}`)
  const added = await fixtures.createOption(`Added ${randomUUID()}`)
  const { organizationId } = getTokenContext(token)
  const email = `company-types-${randomUUID()}@example.test`
  const password = `Fixture-${randomUUID()}!`
  const userId = await createUserFixture(request, token, { email, password, organizationId, roles: [] })
  try {
    await setUserAclVisibility(request, token, {
      userId, organizations: [organizationId],
      features: ['customers.companies.manage', 'customers.companies.view', 'audit_logs.undo_self', 'audit_logs.redo_self'],
    })
    const actor = await withCredentialIsolatedRequest((login) => getAuthToken(login, email, password))
    const creation = await postCompany(request, actor, fixtures, [original.token])
    await expectStatus(creation, 201)
    const id = expectId((await readJsonSafe<{ id: string }>(creation))?.id, 'Created company ID')
    const expectGone = async () => {
      await expectStatus(await apiRequest(request, 'GET', `${companiesPath}/${id}`, { token }), 404)
    }
    const undo = (response: APIResponse, action: string) =>
      undoOk(request, actor, expectOperation(response, action).undoToken, action)

    expect((await fixtures.company(id)).relationshipType).toEqual([original.token])
    const createLog = await undo(creation, 'create classified company')
    await expectGone()
    await redoOk(request, actor, createLog, 'create classified company')
    expect((await fixtures.company(id)).relationshipType).toEqual([original.token])

    const update = await updateCompany(request, actor, id, { relationshipType: [added.token] })
    await expectStatus(update, 200)
    expect((await fixtures.company(id)).relationshipType).toEqual([added.token])
    const updateLog = await undo(update, 'replace company types')
    expect((await fixtures.company(id)).relationshipType).toEqual([original.token])
    await redoOk(request, actor, updateLog, 'replace company types')
    expect((await fixtures.company(id)).relationshipType).toEqual([added.token])

    const removal = await apiRequest(request, 'DELETE', `${companiesPath}?id=${id}`, { token: actor })
    await expectStatus(removal, 200)
    await expectGone()
    const deleteLog = await undo(removal, 'delete classified company')
    expect((await fixtures.company(id)).relationshipType).toEqual([added.token])
    await redoOk(request, actor, deleteLog, 'delete classified company')
    await expectGone()
  } finally {
    await deleteUserIfExists(request, token, userId)
  }
})

type ListRow = { id: string; relationship_type: string[] }
type CompanyListFixture = {
  first: string
  second: string
  empty: ListRow
  firstOnly: ListRow
  secondOnly: ListRow
  both: ListRow
  search: string
  send: (method: string, path: string, data?: unknown) => Promise<APIResponse>
}

const listTest = test.extend<{ companyList: CompanyListFixture }>({
  companyList: async ({ request, token }, run) => {
    const marker = randomUUID()
    const parent = getTokenContext(token)
    const root = await withCredentialIsolatedRequest((login) => getAuthToken(login, 'superadmin'))
    const organizationId = await createOrganizationFixture(request, root, {
      tenantId: parent.tenantId, parentId: parent.organizationId, name: `Type filters ${marker}`,
    })
    const scope = { tenantId: parent.tenantId, organizationId }
    const fixtures = relationshipTypeFixtures(request, token, scope)
    const headers = { Cookie: `om_selected_tenant=${scope.tenantId}; om_selected_org=${organizationId}` }
    try {
      const first = (await fixtures.createOption(`Partner ${marker}`)).token
      const second = (await fixtures.createOption(`Supplier ${marker}`)).token
      const search = `Selected${marker.replaceAll('-', '')}`
      const row = async (displayName: string, tokens: string[]): Promise<ListRow> => ({
        id: await fixtures.createCompany(displayName, tokens),
        relationship_type: [...tokens].sort(),
      })
      const empty = await row(`01 ${search}`, [])
      const firstOnly = await row(`02 Other ${marker}`, [first])
      const secondOnly = await row(`03 ${search}`, [second])
      const both = await row(`04 ${search}`, [second, first])
      await run({
        first, second, empty, firstOnly, secondOnly, both, search,
        send: (method, path, data) => apiRequest(request, method, path, { token, headers, data, retryTransport: false }),
      })
    } finally {
      try {
        await fixtures.cleanup()
      } finally {
        await deleteOrganizationIfExists(request, root, organizationId)
      }
    }
  },
})

function typesRule(operator: FilterRule['operator'], value: string[] | null = null): FilterRule {
  return { type: 'rule', id: randomUUID(), field: 'relationship_type', operator, value }
}

function typeFilters(...children: FilterGroup['children']) {
  return serializeTree({ root: { type: 'group', id: 'root', combinator: 'and', children } })
}

listTest('TC-CRM-7700 company type rules preserve IDs and totals across pages, groups, search and tags', async ({ companyList }) => {
  const { first, second, empty, firstOnly, secondOnly, both, search, send } = companyList
  const expectPages = async (criteria: Record<string, string>, expected: ListRow[]) => {
    const pageSize = 2
    for (let page = 1; page <= Math.max(1, Math.ceil(expected.length / pageSize)); page++) {
      const params = new URLSearchParams({
        sortField: 'displayName', sortDir: 'asc', pageSize: String(pageSize), page: String(page), ...criteria,
      })
      const response = await send('GET', `${companiesPath}?${params}`)
      await expectStatus(response, 200)
      expect(await readJsonSafe(response), params.toString()).toMatchObject({
        total: expected.length, page, items: expected.slice((page - 1) * pageSize, page * pageSize),
      })
    }
  }
  await expectPages({}, [empty, firstOnly, secondOnly, both])
  const anyType = typesRule('has_any_of', [first, second])
  const bothTypes = typesRule('has_all_of', [first, second])
  const noTypes = typesRule('is_empty')
  await expectPages(typeFilters(anyType), [firstOnly, secondOnly, both])
  await expectPages(typeFilters(bothTypes), [both])
  await expectPages(typeFilters(typesRule('has_none_of', [first])), [empty, secondOnly])
  await expectPages(typeFilters(typesRule('has_none_of', [first, second])), [empty])
  await expectPages(typeFilters(noTypes), [empty])
  await expectPages(typeFilters(anyType, typesRule('has_none_of', [second])), [firstOnly])
  await expectPages(typeFilters({ type: 'group', id: 'either', combinator: 'or', children: [bothTypes, noTypes] }), [empty, both])

  const slug = `type-filter-${randomUUID()}`
  const createTag = await send('POST', '/api/customers/tags', { label: slug, slug })
  await expectStatus(createTag, 201)
  const tagId = expectId((await readJsonSafe<{ id: string }>(createTag))?.id, 'Created segmentation tag ID')
  try {
    for (const { id } of [empty, firstOnly, secondOnly]) {
      const assigned = await send('POST', '/api/customers/tags/assign', { entityId: id, tagId })
      expect(assigned.ok(), await assigned.text()).toBe(true)
    }
    await expectPages({ ...typeFilters(anyType), search, tagIds: tagId }, [secondOnly])
  } finally {
    await expectStatus(await send('DELETE', `/api/customers/tags?id=${tagId}`), 200)
  }
})

function csvCells(line: string): string[] {
  return Array.from(`${line},`.matchAll(/(?:"((?:[^"]|"")*)"|([^,"]*)),/g),
    (match) => match[1]?.replaceAll('""', '"') ?? match[2])
}

listTest('TC-CRM-7700 CSV and JSON export every company in the unfiltered and filtered views', async ({ companyList }) => {
  const { first, second, empty, firstOnly, secondOnly, both, send } = companyList
  const views = [
    { exportScope: 'full', criteria: {}, expected: [empty, firstOnly, secondOnly, both] },
    { exportScope: 'view', criteria: {}, expected: [empty, firstOnly, secondOnly, both] },
    { exportScope: 'view', criteria: typeFilters(typesRule('has_any_of', [first, second])), expected: [firstOnly, secondOnly, both] },
  ]
  for (const { exportScope, criteria, expected } of views) {
    const params = new URLSearchParams({ exportScope, pageSize: '2', sortField: 'displayName', sortDir: 'asc', ...criteria })
    const json = await send('GET', `${companiesPath}?${params}&format=json`)
    await expectStatus(json, 200)
    expect(json.headers()['content-type']).toContain('application/json')
    expect(await readJsonSafe(json)).toMatchObject(expected.map((row) => ({
      Id: row.id, 'Relationship Type': row.relationship_type,
    })))

    const csv = await send('GET', `${companiesPath}?${params}&format=csv`)
    await expectStatus(csv, 200)
    expect(csv.headers()['content-type']).toContain('text/csv')
    const [headers, ...rows] = (await csv.text()).trimEnd().split(/\r?\n/).map(csvCells)
    expect(headers).toEqual(expect.arrayContaining(['Id', 'Relationship Type']))
    const idColumn = headers.indexOf('Id')
    const typesColumn = headers.indexOf('Relationship Type')
    expect(rows.map((cells) => [cells[idColumn], cells[typesColumn]])).toEqual(
      expected.map((row) => [row.id, row.relationship_type.join(', ')]),
    )
  }
})

test('TC-CRM-7700 keeps a custom dictionary at the legacy company-relationship-types slug readable, editable, tag-visible and assigned', async ({ request, token }) => {
  const parent = getTokenContext(token)
  const root = await withCredentialIsolatedRequest((login) => getAuthToken(login, 'superadmin'))
  const organizationId = await createOrganizationFixture(request, root, {
    name: `Legacy company types ${randomUUID()}`, tenantId: parent.tenantId, parentId: parent.organizationId,
  })
  const headers = { Cookie: `om_selected_tenant=${parent.tenantId}; om_selected_org=${organizationId}` }
  const send = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, data?: Record<string, unknown>) =>
    apiRequest(request, method, path, { token: root, headers, data, retryTransport: false })
  const companies = relationshipTypeFixtures(request, root, { tenantId: parent.tenantId, organizationId })
  const legacyValue = `legacy-${randomUUID()}`
  const categoryField = `crmTagCategory:${legacyKind}`
  let legacyId: string | null = null
  let upgradeLedgerWritten = false

  const legacyItems = async () => {
    const response = await send('GET', `${legacyDictionaryPath}?labels=base`)
    await expectStatus(response, 200)
    return (await readJsonSafe<{ items?: Array<{ id: string; value: string; label: string }> }>(response))?.items ?? []
  }
  const expectLegacyDictionaryIntact = async (label: string) => {
    expect(await legacyItems()).toEqual([expect.objectContaining({ id: legacyId, value: legacyValue, label })])
    const settings = await send('GET', kindSettingsPath)
    await expectStatus(settings, 200)
    expect((await readJsonSafe<{ items?: Array<{ kind: string }> }>(settings))?.items).toContainEqual(
      expect.objectContaining({ kind: legacyKind, selectionMode: 'multi', visibleInTags: true }),
    )
    const builtIn = await send('GET', `${dictionaryPath}?labels=base`)
    await expectStatus(builtIn, 200)
    const builtInValues = ((await readJsonSafe<{ items?: Array<{ value: string }> }>(builtIn))?.items ?? []).map(({ value }) => value)
    expect(builtInValues).toEqual(expect.arrayContaining(['customer_account', 'partner']))
    expect(builtInValues).not.toContain(legacyValue)
  }

  try {
    const created = await send('POST', legacyDictionaryPath, { value: legacyValue, label: 'Legacy partner' })
    await expectStatus(created, 201)
    legacyId = expectId((await readJsonSafe<{ id: string }>(created))?.id, 'Legacy dictionary entry ID')
    await expectStatus(await send('PATCH', kindSettingsPath, { kind: legacyKind, selectionMode: 'multi', visibleInTags: true }), 200)
    const companyId = await companies.createCompany(`Legacy category company ${randomUUID()}`)
    await expectStatus(await send('PUT', companiesPath, { id: companyId, customFields: { [categoryField]: [legacyValue] } }), 200)
    await expectLegacyDictionaryIntact('Legacy partner')

    const probe = await send('POST', upgradeActionsPath, { actionId: '' })
    if (probe.status() === 400) {
      upgradeLedgerWritten = true
      const applied = await send('POST', upgradeActionsPath, { actionId: 'customers.seed-company-relationship-types' })
      await expectStatus(applied, 200)
      expect(['completed', 'already_completed']).toContain((await readJsonSafe<{ status?: string }>(applied))?.status)
      await expectLegacyDictionaryIntact('Legacy partner')
    }

    await expectStatus(await send('PATCH', `${legacyDictionaryPath}/${legacyId}`, { label: 'Legacy partner (renamed)' }), 200)
    await expectLegacyDictionaryIntact('Legacy partner (renamed)')
    const detail = await send('GET', `${companiesPath}/${companyId}`)
    await expectStatus(detail, 200)
    expect(JSON.stringify(await readJsonSafe(detail))).toContain(legacyValue)
    expect(await companies.company(companyId)).toMatchObject({ relationshipType: [] })
    await expectFieldError(
      await send('PUT', companiesPath, { id: companyId, relationshipType: [legacyValue] }),
      'relationshipType',
    )

    await expectStatus(await send('DELETE', `${legacyDictionaryPath}/${legacyId}`), 200)
    legacyId = null
    expect(await legacyItems()).toEqual([])
  } finally {
    try {
      if (legacyId) await send('DELETE', `${legacyDictionaryPath}/${legacyId}`)
      await companies.cleanup()
      await withClient((client) => client.query(
        'delete from customer_dictionary_kind_settings where organization_id = $1 and tenant_id = $2',
        [organizationId, parent.tenantId],
      ))
      if (upgradeLedgerWritten) {
        await withClient((client) => client.query('delete from upgrade_action_runs where organization_id = $1', [organizationId]))
      }
    } finally {
      await deleteOrganizationIfExists(request, root, organizationId)
    }
  }
})

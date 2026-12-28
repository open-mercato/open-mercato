import { randomUUID } from 'node:crypto'
import { expect } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser, createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { expectOperation, redoOk, skipIfUndoTestsDisabled, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'
import { OPTIMISTIC_LOCK_CONFLICT_CODE } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { serializeTree, type FilterOperator } from '@open-mercato/shared/lib/query/advanced-filter'
import {
  expectPublicResponse, expectStatus, selectedScope, withRelationshipHealthEditor, type HealthApi,
} from './helpers/relationshipHealth'

export const integrationMeta = { dependsOnModules: ['customers', 'directory', 'auth', 'entities', 'audit_logs'] }

const dictionaries = '/api/customers/dictionaries'
const healthDictionary = `${dictionaries}/relationship_health`
const companyProfile = 'customers:customer_company_profile'
const personProfile = 'customers:customer_person_profile'
const test = withRelationshipHealthEditor([
  ...[companyProfile, personProfile].flatMap((profile) => [
    [profile, 'lifecycle_stage', ['legacy-stage']] as const,
    [profile, 'status', ['legacy-status']] as const,
    [profile, 'temperature', ['legacy-temperature']] as const,
  ]),
  [personProfile, 'renewal_quarter', ['Q3']],
  [personProfile, 'relationship_health', ['person-only']],
])

async function expectRoundTrip(api: HealthApi, id: string, value: string | null) {
  const record = await api.expectHealth(id, value)
  expect(await api.list({ id })).toMatchObject({ total: 1, items: [{ id, relationship_health: value }] })
  return record
}

for (const resource of ['people', 'companies'] as const) {
  test(`TC-CRM-7700 ${resource} round-trip omitted, null and 150-character health and reject 151`, async ({ health, editor }) => {
    const api = health.customers(resource, { token: editor })
    const token = `Unknown-${randomUUID()}`.padEnd(150, 'x')
    const vocabulary = async () => {
      const response = await api.send('GET', healthDictionary)
      await expectStatus(response)
      return readJsonSafe(response)
    }
    const before = await vocabulary()
    const typed = await api.create({ relationshipHealth: token })
    const omitted = await api.create()
    const cleared = await api.create({ relationshipHealth: null })
    await expectRoundTrip(api, typed, token)
    await expectRoundTrip(api, omitted, null)
    await expectRoundTrip(api, cleared, null)
    await api.update(omitted, { relationshipHealth: `  ${token}  ` })
    await expectRoundTrip(api, omitted, token)
    await api.update(typed, { description: 'Unrelated edit' })
    await expectRoundTrip(api, typed, token)
    const invalid = { relationshipHealth: `${token}x` }
    await expectStatus((await api.post(invalid)).response, 400)
    await expectStatus(await api.send('PUT', api.path, { id: typed, ...invalid }), 400)
    await expectRoundTrip(api, typed, token)
    await api.update(typed, { relationshipHealth: null })
    await expectRoundTrip(api, typed, null)
    expect(await vocabulary()).toEqual(before)
  })

  test(`TC-CRM-7700 ${resource} reject a stale health edit and retain the new version`, async ({ health, editor }) => {
    const api = health.customers(resource, { token: editor })
    const id = await api.create({ relationshipHealth: 'healthy' })
    const original = await api.expectHealth(id, 'healthy')
    const response = await api.update(id, { relationshipHealth: 'monitor' }, original.updatedAt)
    const saved = await api.expectHealth(id, 'monitor')
    expect(Date.parse(saved.updatedAt)).toBeGreaterThan(Date.parse(original.updatedAt))
    expect(await readJsonSafe(response)).toMatchObject({ updatedAt: saved.updatedAt })
    const stale = await api.send('PUT', api.path, { id, relationshipHealth: null }, original.updatedAt)
    await expectStatus(stale, 409)
    expect(await readJsonSafe(stale)).toMatchObject({ code: OPTIMISTIC_LOCK_CONFLICT_CODE })
    expect(await api.expectHealth(id, 'monitor', resource === 'companies' ? 'monitor' : undefined)).toEqual(saved)
  })

  test(`TC-CRM-7700 ${resource} undo and redo restore health and the company mirror together`, async ({ request, health, editor }) => {
    skipIfUndoTestsDisabled()
    const api = health.customers(resource, { token: editor })
    const id = await api.create({ relationshipHealth: 'healthy' })
    const mirror = (value: string) => resource === 'companies' ? value : undefined
    await api.expectHealth(id, 'healthy', mirror('healthy'))
    await api.update(id, { relationshipHealth: 'TenantOnly' })
    await api.expectHealth(id, 'TenantOnly', mirror('healthy'))
    const response = await api.update(id, { relationshipHealth: 'at_risk' })
    const operation = expectOperation(response, 'change relationship health')
    await api.expectHealth(id, 'at_risk', mirror('at_risk'))
    const logId = await undoOk(request, editor, operation.undoToken, 'change relationship health')
    await api.expectHealth(id, 'TenantOnly', mirror('healthy'))
    await redoOk(request, editor, logId, 'change relationship health')
    await api.expectHealth(id, 'at_risk', mirror('at_risk'))
  })
}

test('TC-CRM-7700 person custom health stays independent of native health', async ({ health, editor }) => {
  const api = health.customers('people', { token: editor })
  const id = await api.create({ cf_relationship_health: 'person-only' })
  await api.expectHealth(id, null, 'person-only')
  await api.update(id, { relationshipHealth: 'monitor' })
  await api.expectHealth(id, 'monitor', 'person-only')
  await api.update(id, { relationshipHealth: null })
  await api.expectHealth(id, null, 'person-only')
})

const legacyPayloads = {
  cf_relationship_health: (value: unknown) => ({ cf_relationship_health: value }),
  'cf:relationship_health': (value: unknown) => ({ 'cf:relationship_health': value }),
  customValues: (value: unknown) => ({ customValues: { relationship_health: value } }),
  'customFields object': (value: unknown) => ({ customFields: { relationship_health: value } }),
  'customFields array': (value: unknown) => ({ customFields: [{ key: 'relationship_health', value }] }),
}

for (const [alias, payload] of Object.entries(legacyPayloads)) {
  test(`TC-CRM-7700 company bridge via ${alias} promotes changes, preserves stale mirrors and honors native edits`, async ({ health, editor }) => {
    const api = health.customers('companies', { token: editor })
    const id = await api.create(payload('healthy'))
    await api.expectHealth(id, 'healthy', 'healthy')
    await api.update(id, payload('monitor'))
    await api.expectHealth(id, 'monitor', 'monitor')
    await api.update(id, { relationshipHealth: 'TenantOnly' })
    await api.expectHealth(id, 'TenantOnly', 'monitor')
    await api.update(id, payload('monitor'))
    await api.expectHealth(id, 'TenantOnly', 'monitor')
    await api.update(id, { ...payload('healthy'), relationshipHealth: 'at_risk' })
    await api.expectHealth(id, 'at_risk', 'at_risk')
    await api.update(id, payload(null))
    await api.expectHealth(id, null, null)
    await api.update(id, { relationshipHealth: 'TenantOnly' })
    await api.update(id, payload(null))
    await api.expectHealth(id, 'TenantOnly', null)
    for (const invalid of ['invalid-legacy-token', 42, 'x'.repeat(151)]) {
      await expectStatus(await api.send('PUT', api.path, { id, ...payload(invalid) }), 400)
      await api.expectHealth(id, 'TenantOnly', null)
    }
  })

  test(`TC-CRM-7700 company bridge via ${alias} ignores a case-only legacy resend`, async ({ health, editor }) => {
    const api = health.customers('companies', { token: editor })
    const id = await api.create({ relationshipHealth: 'healthy' })
    await api.update(id, { relationshipHealth: 'TenantOnly' })
    await api.expectHealth(id, 'TenantOnly', 'healthy')
    await api.update(id, payload('HeAlThY'))
    await api.expectHealth(id, 'TenantOnly', 'healthy')
  })
}

test('TC-CRM-7700 company bridge respects alias order and native precedence on create and clear', async ({ health, editor }) => {
  const api = health.customers('companies', { token: editor })
  const id = await api.create({
    cf_relationship_health: 'healthy',
    'cf:relationship_health': 'monitor',
    customValues: { relationship_health: 'healthy' },
    customFields: [{ key: 'relationship_health', value: 'monitor' }, { key: 'relationship_health', value: 'at_risk' }],
  })
  await api.expectHealth(id, 'at_risk', 'at_risk')
  await api.update(id, { customFields: { relationship_health: 'healthy' }, cf_relationship_health: 'monitor' })
  await api.expectHealth(id, 'monitor', 'monitor')
  const native = await api.create({ relationshipHealth: 'HeAlThY', cf_relationship_health: 'at_risk' })
  await api.expectHealth(native, 'HeAlThY', 'healthy')
  await api.update(native, { cf_relationship_health: 'monitor', relationshipHealth: null })
  await api.expectHealth(native, null, null)
})

test('TC-CRM-7700 company bridge ignores a valueless customFields entry and validates blank legacy array entries', async ({ health, editor }) => {
  const api = health.customers('companies', { token: editor })
  const id = await api.create({ relationshipHealth: 'TenantOnly' })
  await api.expectHealth(id, 'TenantOnly', null)
  await api.update(id, { customFields: [{ key: 'relationship_health' }] })
  await api.expectHealth(id, 'TenantOnly', null)
  for (const blank of [[' '], ['healthy', ' ']]) {
    await expectStatus(await api.send('PUT', api.path, { id, cf_relationship_health: blank }), 400)
    await api.expectHealth(id, 'TenantOnly', null)
  }
})

test('TC-CRM-7700 tags-dialog custom field round-trip preserves native health and its stale mirror', async ({ health, editor }) => {
  const api = health.customers('companies', { token: editor })
  const id = await api.create({ relationshipHealth: 'healthy', cf_renewal_quarter: 'Q2' })
  await api.update(id, { relationshipHealth: 'TenantOnly' })
  const { customFields, record } = await api.detail(id)
  expect(customFields).toMatchObject({ relationship_health: 'healthy', renewal_quarter: 'Q2' })
  const stripped: Record<string, unknown> = { ...customFields, renewal_quarter: 'Q3' }
  delete stripped.relationship_health
  await api.update(id, { customFields: stripped }, record.updatedAt)
  await api.expectHealth(id, 'TenantOnly', 'healthy')
  expect((await api.detail(id)).customFields.renewal_quarter).toBe('Q3')
  expect((await api.list({ id })).items).toMatchObject([
    { id, relationship_health: 'TenantOnly', cf_relationship_health: 'healthy' },
  ])
  const csv = await api.send('GET', `${api.path}?id=${id}&format=csv&exportScope=view`)
  await expectPublicResponse(csv)
  const [headers, cells] = (await csv.text()).trimEnd().split(/\r?\n/).map(csvCells)
  expect(cells[headers.indexOf('Relationship Health')]).toBe('TenantOnly')
  expect(cells[headers.indexOf('Relationship Health (cf_relationship_health)')]).toBe('healthy')
})

function csvCells(line: string): string[] {
  return Array.from(`${line},`.matchAll(/(?:"((?:[^"]|"")*)"|([^,"]*)),/g),
    (match) => match[1]?.replaceAll('""', '"') ?? match[2])
}

type HealthRow = { id: string; relationship_health: string | null }

async function expectFilteredView(api: HealthApi, params: Record<string, string>, expected: HealthRow[]) {
  const criteria = { ...params, pageSize: '1' }
  const first = await api.list(criteria)
  expect(first.total).toBe(expected.length)
  expect(first.items).toHaveLength(1)
  expect(expected.map(({ id }) => id)).toContain(first.items[0].id)
  const list = await api.list({ ...criteria, pageSize: '100' })
  expect(list.total).toBe(expected.length)
  expect(list.items).toHaveLength(expected.length)
  const healthValues = (rows: HealthRow[]) => Object.fromEntries(rows.map((row) => [row.id, row.relationship_health ?? '']))
  expect(healthValues(list.items)).toEqual(healthValues(expected))
  const query = new URLSearchParams({ ...criteria, format: 'csv', exportScope: 'view' })
  const response = await api.send('GET', `${api.path}?${query}`)
  await expectPublicResponse(response)
  expect(response.headers()['content-type']).toContain('text/csv')
  const [headers, ...rows] = (await response.text()).trimEnd().split(/\r?\n/).map(csvCells)
  expect(headers).toEqual(expect.arrayContaining(['Id', 'Relationship Health']))
  expect(rows).toHaveLength(list.total)
  const idColumn = headers.indexOf('Id')
  const healthColumn = headers.indexOf('Relationship Health')
  expect(Object.fromEntries(rows.map((cells) => [cells[idColumn], cells[healthColumn]]))).toEqual(healthValues(list.items))
}

function nestedRule(operator: FilterOperator, value: unknown, alternativeId: string) {
  return serializeTree({ root: {
    id: 'root', type: 'group', combinator: 'and',
    children: [
      { type: 'rule', id: 'stage', field: 'lifecycle_stage', operator: 'is', value: 'included' },
      { type: 'group', id: 'either', combinator: 'or', children: [
        { type: 'rule', id: 'health', field: 'relationship_health', operator, value },
        { type: 'rule', id: 'alternative', field: 'id', operator: 'is', value: alternativeId },
      ] },
    ],
  } })
}

for (const resource of ['people', 'companies'] as const) {
  test(`TC-CRM-7700 ${resource} match case-insensitive health before pagination and reject contains`, async ({ health, editor }) => {
    const api = health.customers(resource, { token: editor })
    const empty = await api.create()
    const first = await api.create({ relationshipHealth: 'Healthy' })
    const second = await api.create({ relationshipHealth: 'HEALTHY' })
    const other = await api.create({ relationshipHealth: 'monitor' })
    const ids = [empty, first, second, other].join(',')
    await expectFilteredView(api, { ids, relationshipHealth: '  hEaLtHy  ' }, [
      { id: first, relationship_health: 'Healthy' }, { id: second, relationship_health: 'HEALTHY' },
    ])
    const unsupported = new URLSearchParams({ ids, ...nestedRule('contains', 'health', other) })
    await expectStatus(await api.send('GET', `${api.path}?${unsupported}`), 400)
    for (const [operator, value] of [
      ['is', '   '],
      ['is_any_of', []],
      ['is_any_of', ['', '  ']],
      ['is_none_of', ['healthy', 42]],
      ['is', 'x'.repeat(151)],
    ] as const) {
      await test.step(`${operator} ${JSON.stringify(value)} is rejected`, async () => {
        const invalid = new URLSearchParams({ ids, ...nestedRule(operator, value, other) })
        const response = await api.send('GET', `${api.path}?${invalid}`)
        await expectStatus(response, 400)
        expect(await response.json()).toEqual({ error: expect.stringMatching(/\S/) })
      })
    }
  })

  test(`TC-CRM-7700 ${resource} nested health rules preserve groups, null semantics, totals and CSV rows`, async ({ health, editor }) => {
    const api = health.customers(resource, { token: editor })
    const row = async (value: string | null, lifecycleStage = 'included'): Promise<HealthRow> => ({
      id: await api.create({ relationshipHealth: value, lifecycleStage }), relationship_health: value,
    })
    const empty = await row(null)
    const healthy = await row('Healthy')
    const monitor = await row('Monitor')
    const other = await row('Other')
    const alternative = await row('healthy')
    const excluded = await row('healthy', 'excluded')
    const ids = [empty, healthy, monitor, other, alternative, excluded].map(({ id }) => id).join(',')
    for (const [operator, value, matches] of [
      ['is', 'mOnItOr', [monitor]],
      ['is_not', 'HEALTHY', [monitor, other]],
      ['is_any_of', ['HEALTHY', 'monitor'], [healthy, monitor]],
      ['is_none_of', ['HEALTHY', 'monitor'], [other]],
      ['is_empty', null, [empty]],
      ['is_not_empty', null, [healthy, monitor, other]],
    ] as const) {
      await test.step(operator, async () => {
        await expectFilteredView(api, { ids, ...nestedRule(operator, value, alternative.id) }, [...matches, alternative])
      })
    }
  })

  test(`TC-CRM-7700 ${resource} scope health to the selected organization, descendants and tenant`, async ({ request, health, editor }) => {
    const actor = await createMultiOrgAdmin(request, {
      label: `health-${resource}`, features: [`customers.${resource}.view`, `customers.${resource}.manage`],
    })
    health.onCleanup(actor.cleanup)
    const selectedId = expectId(actor.otherOrgId, 'Selected organization ID')
    expect(selectedId).not.toBe(actor.homeOrgId)
    const foreign = await health.tenant()
    expect(foreign.tenantId).not.toBe(actor.tenantId)
    const childId = await createOrganizationFixture(request, foreign.token, {
      name: `Health child ${randomUUID()}`, tenantId: actor.tenantId, parentId: selectedId,
    })
    health.onCleanup(() => deleteOrganizationIfExists(request, foreign.token, childId))
    const scoped = (organizationId: string) => health.customers(resource, {
      token: actor.token, headers: selectedScope(actor.tenantId, organizationId),
    })
    const home = scoped(actor.homeOrgId)
    const selected = health.customers(resource, { token: actor.token, headers: actor.selectedOrgHeaders })
    const child = scoped(childId)
    const outside = health.customers(resource, foreign)
    const relationshipHealth = `Mixed-${randomUUID()}`
    const denied = health.customers(resource, { token: editor })
    const deniedId = await denied.create({ relationshipHealth })
    const homeId = await home.create({ relationshipHealth })
    const selectedRecordId = await selected.create({ relationshipHealth })
    const descendantId = await child.create({ relationshipHealth })
    const foreignId = await outside.create({ relationshipHealth })
    await selected.create({ relationshipHealth: 'other' })
    const query = { relationshipHealth: relationshipHealth.toUpperCase() }
    const match = (id: string) => ({ id, relationship_health: relationshipHealth })
    await expectFilteredView(selected, query, [match(selectedRecordId), match(descendantId)])
    await expectFilteredView(home, query, [match(homeId)])
    await expectFilteredView(child, query, [match(descendantId)])
    await expectFilteredView(outside, query, [match(foreignId)])
    for (const id of [deniedId, foreignId]) {
      await expectStatus(await selected.send('GET', `${selected.path}/${id}`), 404)
      await expectStatus(await selected.send('PUT', selected.path, { id, relationshipHealth: null }), 404)
    }
    await denied.expectHealth(deniedId, relationshipHealth)
    await outside.expectHealth(foreignId, relationshipHealth)
  })
}

test('TC-CRM-7700 a company viewer cannot create or change health through native or legacy fields', async ({ request, health }) => {
  const viewer = await createMinimalRoleUser(request, { label: 'health-viewer', features: ['customers.companies.view'] })
  health.onCleanup(viewer.cleanup)
  const writer = health.customers('companies', { token: await getAuthToken(request, 'admin') })
  const id = await writer.create({ relationshipHealth: 'healthy' })
  const api = health.customers('companies', { token: viewer.token, headers: viewer.selectedOrgHeaders })
  await api.expectHealth(id, 'healthy')
  await expectStatus((await api.post({ relationshipHealth: 'monitor' })).response, 403)
  for (const fields of [{ relationshipHealth: 'monitor' }, { cf_relationship_health: 'at_risk' }]) {
    await expectStatus(await api.send('PUT', api.path, { id, ...fields }), 403)
  }
  await writer.expectHealth(id, 'healthy')
})

test('TC-CRM-7700 entity records block writes to the customers system entity', async ({ health, editor }) => {
  const api = health.customers('companies', { token: editor })
  const id = await api.create({ relationshipHealth: 'monitor' })
  const entityId = 'customers:customer_entity'
  for (const method of ['POST', 'PUT']) {
    const response = await api.send(method, '/api/entities/records', {
      entityId, recordId: id, values: { relationship_health: 'healthy' },
    })
    await expectStatus(response, 400)
    expect(await readJsonSafe(response)).toMatchObject({ entityId, code: 'system_entity_records_blocked' })
  }
  await api.expectHealth(id, 'monitor', 'monitor')
})

for (const resource of ['people', 'companies'] as const) {
  test(`TC-CRM-7700 ${resource} health edits preserve neighboring classifications, custom mirrors and choices`, async ({ health, editor }) => {
    const api = health.customers(resource, { token: editor })
    const neighbors: Record<string, string> = {
      status: `active-${resource}`, lifecycleStage: `customer-${resource}`,
      ...(resource === 'companies' ? { temperature: `warm-${resource}`, renewalQuarter: 'Q2' } : {}),
    }
    const mirrors = {
      status: 'legacy-status', lifecycle_stage: 'legacy-stage', temperature: 'legacy-temperature', renewal_quarter: 'Q3',
    }
    const categories: Record<string, string> = {
      statuses: neighbors.status, 'lifecycle-stages': neighbors.lifecycleStage,
      ...(resource === 'companies' ? { temperature: neighbors.temperature, 'renewal-quarters': neighbors.renewalQuarter } : {}),
    }
    for (const [kind, value] of Object.entries(categories)) {
      const path = `${dictionaries}/${kind}`
      const created = await api.send('POST', path, { value, label: `Choice ${value}` })
      await expectStatus(created, 201)
      const entryId = expectId((await readJsonSafe<{ id: string }>(created))?.id, `Created ${kind} option`)
      health.onCleanup(async () => expectStatus(await api.send('DELETE', `${path}/${entryId}`)))
    }
    const choices = async () => Promise.all(Object.entries(categories).map(async ([kind, value]) => {
      const response = await api.send('GET', `${dictionaries}/${kind}?labels=base`)
      await expectStatus(response)
      const body = await readJsonSafe<{ items: unknown[] }>(response)
      expect(body?.items).toContainEqual(expect.objectContaining({ value, label: `Choice ${value}` }))
      return body
    }))
    const id = await api.create({ ...neighbors, customFields: mirrors })
    const expectNeighbors = async () => {
      const { record, customFields } = await api.detail(id)
      expect(record).toMatchObject(neighbors)
      expect(customFields).toMatchObject(mirrors)
    }
    await expectNeighbors()
    const before = await choices()
    for (const value of ['healthy', 'monitor', null]) {
      const fields = resource === 'companies' && value === 'monitor'
        ? { cf_relationship_health: value }
        : { relationshipHealth: value }
      await api.update(id, fields)
      await api.expectHealth(id, value)
      await expectNeighbors()
      expect(await choices()).toEqual(before)
    }
  })
}

test('TC-CRM-7700 health-only deployment does not register classification reconciliation', async ({ request }) => {
  const token = await getAuthToken(request, 'superadmin')
  await expectStatus(await apiRequest(request, 'POST', '/api/customers/classification-reconcile', { token, data: {} }), 404)
})

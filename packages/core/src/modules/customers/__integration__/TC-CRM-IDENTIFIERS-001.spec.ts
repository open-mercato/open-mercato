import { randomUUID } from 'node:crypto'
import { expect, test as base, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { createUserFixture, deleteUserIfExists, setUserAclVisibility } from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { expectOperation, redoByLogId, redoOk, skipIfUndoTestsDisabled, undoByToken, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'
import { OPTIMISTIC_LOCK_CONFLICT_CODE, OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

export const integrationMeta = { dependsOnModules: ['customers', 'auth', 'audit_logs'] }

const companies = '/api/customers/companies'
const identifiers = '/api/customers/company-identifiers'
const preview = `${identifiers}/duplicates`
const vat = { category: 'tax', type: 'eu_vat', country: 'DE', value: 'de 00-193' }
const registration = { category: 'registration', type: 'de_hrb', country: 'DE', value: 'HRB 191' }
type Identifier = typeof vat & {
  id: string
  companyEntityId: string
  isPrimary: boolean
  rawValue: string
  updatedAt: string
  verifiedAt: string | null
  verificationSource: string | null
}
type Result = { items: Identifier[]; total: number }
type Detail = { company: { updatedAt: string }; profile: { taxId: string | null } }
type Preview = { matches: { companyEntityId: string; displayName: string }[]; truncated: boolean }

async function status(pending: Promise<APIResponse> | APIResponse, expected = 200) {
  const response = await pending
  expect(response.status(), await response.text()).toBe(expected)
  return response
}

async function json<Body>(pending: Promise<APIResponse> | APIResponse, expected = 200) {
  const body = await readJsonSafe<Body>(await status(pending, expected))
  expect(body).toBeTruthy()
  return body!
}

function companyFixtures(request: APIRequestContext, token: string) {
  const created = new Set<string>()
  const send = (method: string, path: string, data?: unknown, version?: string, actor = token) =>
    apiRequest(request, method, path, {
      data, token: actor, retryTransport: false,
      headers: version ? { [OPTIMISTIC_LOCK_HEADER_NAME]: version } : undefined,
    })
  const postCompany = async (data: Record<string, unknown>, actor = token) => {
    const response = await send('POST', companies, { displayName: `Identifier ${randomUUID()}`, ...data }, undefined, actor)
    if (response.ok()) created.add(expectId((await readJsonSafe<{ id: string }>(response))?.id, 'Expected a company ID'))
    return response
  }
  return {
    send,
    postCompany,
    create: async (data: Record<string, unknown> = {}) => (await json<{ id: string }>(postCompany(data), 201)).id,
    detail: (id: string) => json<Detail>(send('GET', `${companies}/${id}`)),
    list: (companyId: string) => json<Result>(send('GET', `${identifiers}?companyEntityId=${companyId}`)),
    cleanup: async () => {
      for (const id of created) await deleteEntityIfExists(request, token, companies, id)
    },
  }
}

const test = base.extend<{ admin: string; crm: ReturnType<typeof companyFixtures>; actor: string }>({
  admin: async ({}, provideFixture) => { await provideFixture(await withCredentialIsolatedRequest((login) => getAuthToken(login, 'admin'))) },
  crm: async ({ request, admin }, provideFixture) => {
    const crm = companyFixtures(request, admin)
    try {
      await provideFixture(crm)
    } finally {
      await crm.cleanup()
    }
  },
  actor: async ({ request, admin }, provideFixture) => {
    skipIfUndoTestsDisabled()
    const { organizationId } = getTokenContext(admin)
    const email = `identifier-${randomUUID()}@example.test`
    const password = `Fixture-${randomUUID()}!`
    const userId = await createUserFixture(request, admin, { email, password, organizationId, roles: [] })
    try {
      await setUserAclVisibility(request, admin, {
        userId, organizations: [organizationId],
        features: ['customers.companies.manage', 'customers.companies.view', 'audit_logs.undo_self', 'audit_logs.redo_self'],
      })
      await provideFixture(await withCredentialIsolatedRequest((login) => getAuthToken(login, email, password)))
    } finally {
      await deleteUserIfExists(request, admin, userId)
    }
  },
})

test('TC-CRM-IDENTIFIERS-001 atomically saves drafts and preserves the primary through the VAT API', async ({ crm }) => {
  const marker = `Duplicate draft ${randomUUID()}`
  const duplicate = await json<{ code: string }>(crm.postCompany({
    displayName: marker, identifiers: [vat, { ...vat, value: 'DE00193' }],
  }), 409)
  expect(duplicate.code).toBe('company_identifier_duplicate')
  const search = await json<{ items: unknown[] }>(crm.send('GET', `${companies}?search=${encodeURIComponent(marker)}`))
  expect(search.items).toHaveLength(0)
  await status(crm.postCompany({ identifiers: [{ ...vat, country: 'GB' }] }), 422)
  const id = await crm.create({ identifiers: [registration, vat] })
  const first = await crm.list(id)
  expect(first.total).toBe(2)
  const primary = first.items.find((row) => row.isPrimary)!
  expect(primary).toMatchObject({
    companyEntityId: id, type: vat.type, rawValue: vat.value, value: 'DE00193', normalizationVersion: 1,
    verifiedAt: null, verificationSource: null, updatedAt: expect.any(String),
  })
  expect(JSON.stringify(first)).not.toMatch(/value_?hash/i)
  const before = await crm.detail(id)
  expect(before.profile.taxId).toBe('DE00193')
  await status(crm.send('PUT', companies, { id, taxId: 'DE00193', legalName: 'Renamed' }, before.company.updatedAt))
  expect((await crm.list(id)).items).toContainEqual(primary)
  await status(crm.send('PUT', companies, { id, identifiers: [] }), 400)
  await status(crm.send('PUT', companies, { id, profile: { taxId: '00 X-5' } }))
  expect((await crm.list(id)).items).toContainEqual(expect.objectContaining({
    id: primary.id, value: '00 X-5', rawValue: '00 X-5', country: null, type: 'generic_tax',
  }))
  await status(crm.send('PUT', companies, { id, taxId: null }))
  expect((await crm.list(id)).items).toMatchObject([{ type: registration.type, isPrimary: false }])
  expect((await crm.detail(id)).profile.taxId).toBeNull()
  const legacy = await crm.create({ taxId: '00 X-5', identifiers: [vat] })
  expect((await crm.list(legacy)).items.find((row) => row.isPrimary)).toMatchObject({ type: 'generic_tax', value: '00 X-5' })
})

test('TC-CRM-IDENTIFIERS-001 rejects a stale VAT clear after reformatting the primary', async ({ crm }) => {
  const id = await crm.create({ identifiers: [vat] })
  const before = await crm.detail(id)
  const [primary] = (await crm.list(id)).items
  await status(crm.send('PUT', identifiers, { id: primary.id, value: 'DE00193' }, primary.updatedAt))
  const after = await crm.detail(id)
  expect(after.company.updatedAt).not.toBe(before.company.updatedAt)
  expect(after.profile.taxId).toBe(before.profile.taxId)
  const conflict = await json(crm.send('PUT', companies, { id, taxId: null }, before.company.updatedAt), 409)
  expect(conflict).toMatchObject({ code: OPTIMISTIC_LOCK_CONFLICT_CODE })
  expect((await crm.list(id)).items).toMatchObject([{ id: primary.id, rawValue: 'DE00193', isPrimary: true }])
})

test('TC-CRM-IDENTIFIERS-001 surfaces a conflict for a versioned child write after clearing VAT', async ({ crm }) => {
  const id = await crm.create({ identifiers: [vat] })
  const [primary] = (await crm.list(id)).items
  const path = `${identifiers}?id=${primary.id}`
  await status(crm.send('PUT', companies, { id, taxId: null }))
  await status(crm.send('GET', path), 404)
  await status(crm.send('DELETE', path), 404)
  const edit = crm.send('PUT', identifiers, { id: primary.id, value: 'DE123' }, primary.updatedAt)
  expect(await json(edit, 409)).toMatchObject({ code: OPTIMISTIC_LOCK_CONFLICT_CODE })
  const remove = crm.send('DELETE', path, undefined, primary.updatedAt)
  expect(await json(remove, 409)).toMatchObject({ code: OPTIMISTIC_LOCK_CONFLICT_CODE })
  expect((await crm.list(id)).items).toEqual([])
})

test('TC-CRM-IDENTIFIERS-001 validates manual entry, serializes duplicate creation and rejects stale child writes', async ({ crm }) => {
  const companyEntityId = await crm.create()
  const parent = await crm.detail(companyEntityId)
  const draft = { companyEntityId, ...vat }
  await status(crm.send('GET', identifiers), 400)
  await status(crm.send('GET', `${identifiers}?companyEntityId=${companyEntityId}&pageSize=101`), 400)
  await status(crm.send('POST', identifiers, { ...draft, country: 'ZZ' }), 400)
  await status(crm.send('POST', identifiers, { ...draft, verifiedAt: new Date().toISOString() }), 400)
  await status(crm.send('POST', identifiers, { ...draft, category: 'registration' }), 422)
  const race = await Promise.all(['de 00-193', 'DE00193'].map((value) => crm.send('POST', identifiers, { ...draft, value })))
  expect(race.map((response) => response.status()).sort()).toEqual([201, 409])
  const winner = await json<{ id: string; updatedAt: string }>(race.find((response) => response.status() === 201)!, 201)
  const list = await crm.send('GET', `${identifiers}?id=${winner.id}`)
  expect(list.headers()['cache-control']).toContain('no-store')
  expect((await json<Result>(list)).items).toMatchObject([{ ...winner, value: 'DE00193' }])
  const expectCompanyListMirror = async (detail: Detail) => {
    const response = await crm.send('GET', `${companies}?id=${companyEntityId}`)
    expect(response.headers()['x-om-cache']).toBeUndefined()
    const result = await json<{ items: { id: string; tax_id: string | null; updated_at: string }[] }>(response)
    expect(result.items).toMatchObject([{ id: companyEntityId, tax_id: detail.profile.taxId }])
    expect(new Date(result.items[0].updated_at).toISOString()).toBe(detail.company.updatedAt)
  }
  const mirror = await crm.detail(companyEntityId)
  expect(mirror.profile.taxId).toBe('DE00193')
  await expectCompanyListMirror(mirror)
  expect(mirror.company.updatedAt).not.toBe(parent.company.updatedAt)
  await status(crm.send('PUT', companies, { id: companyEntityId, taxId: 'stale' }, parent.company.updatedAt), 409)
  const change = await json<{ updatedAt: string }>(crm.send('PUT', identifiers, {
    id: winner.id, value: 'DE00194',
  }, winner.updatedAt))
  expect(change.updatedAt).not.toBe(winner.updatedAt)
  for (const stale of [
    crm.send('PUT', identifiers, { id: winner.id, value: 'DE00195' }, winner.updatedAt),
    crm.send('DELETE', `${identifiers}?id=${winner.id}`, undefined, winner.updatedAt),
  ]) expect(await json(stale, 409)).toMatchObject({ code: OPTIMISTIC_LOCK_CONFLICT_CODE })
  const updated = await crm.detail(companyEntityId)
  expect(updated.profile.taxId).toBe('DE00194')
  await expectCompanyListMirror(updated)
  await status(crm.send('DELETE', `${identifiers}?id=${winner.id}`, undefined, change.updatedAt))
  expect((await crm.list(companyEntityId)).total).toBe(0)
  expect((await crm.detail(companyEntityId)).profile.taxId).toBeNull()
  await status(crm.send('GET', `${identifiers}?id=${winner.id}`), 404)
})

test('TC-CRM-IDENTIFIERS-001 checks unknown types without conflating case, warns and still permits shared numbers', async ({ crm }) => {
  const value = `Ab-00 ${randomUUID()}`
  const draft = { ...registration, type: 'sample.removed', value }
  const displayName = `Shared registration ${randomUUID()}`
  const branch = await crm.create({ displayName, identifiers: [draft] })
  const [row] = (await crm.list(branch)).items
  expect(row).toMatchObject({ value: value.replace(' ', ''), rawValue: value })
  const normalized = { ...draft, value: row.value }
  const response = await crm.send('POST', preview, normalized)
  expect(response.headers()['cache-control']).toContain('no-store')
  expect(await json<Preview>(response)).toEqual({ matches: [{ companyEntityId: branch, displayName }], truncated: false })
  expect(await json<Preview>(crm.send('POST', preview, { ...normalized, value: row.value.toLowerCase() })))
    .toEqual({ matches: [], truncated: false })
  const id = await crm.create()
  await status(crm.send('POST', identifiers, { ...normalized, companyEntityId: id }), 201)
  expect(await json<Preview>(crm.send('POST', preview, { ...normalized, companyEntityId: id })))
    .toEqual({ matches: [{ companyEntityId: branch, displayName }], truncated: false })
  await status(crm.send('PUT', identifiers, { id: row.id, value: 'a 00-91' }, row.updatedAt))
  expect((await crm.list(branch)).items).toMatchObject([{ id: row.id, value: 'a00-91', rawValue: 'a 00-91' }])
})

test('TC-CRM-IDENTIFIERS-001 truncates warnings at twenty distinct companies', async ({ crm }) => {
  test.slow()
  const draft = { ...registration, value: randomUUID().replaceAll('-', '') }
  const ids = new Set<string>()
  for (let index = 0; index < 21; index++) ids.add(await crm.create({ identifiers: [draft] }))
  const result = await json<Preview>(crm.send('POST', preview, draft))
  expect(result.truncated).toBe(true)
  expect(new Set(result.matches.map((match) => match.companyEntityId)).size).toBe(20)
  expect(result.matches.every((match) => ids.has(match.companyEntityId))).toBe(true)
})

test('TC-CRM-IDENTIFIERS-001 restores encrypted identifiers and verification across child and company replay', async ({ request, admin, actor, crm }) => {
  test.slow()
  const { organizationId, tenantId } = getTokenContext(admin)
  const undo = (response: APIResponse, action: string) =>
    undoOk(request, actor, expectOperation(response, action).undoToken, action)
  const create = await crm.postCompany({ identifiers: [vat] }, actor)
  const { id } = await json<{ id: string }>(create, 201)
  const [original] = (await crm.list(id)).items
  const created = await undo(create, 'create with draft')
  await status(crm.send('GET', `${companies}/${id}`), 404)
  await redoOk(request, actor, created, 'create with draft')
  expect((await crm.list(id)).items).toEqual([original])
  const verifiedAt = '2026-10-25T10:00:00.000Z'
  await withClient(async (client) => {
    const result = await client.query(
      `update customer_company_identifiers set verified_at = $1, verification_source = 'fixture'
       where id = $2 and company_entity_id = $3 and tenant_id = $4 and organization_id = $5`,
      [verifiedAt, original.id, id, tenantId, organizationId],
    )
    expect(result.rowCount).toBe(1)
  })
  const update = await status(crm.send('PUT', identifiers, { id: original.id, value: 'DE00999' }, original.updatedAt, actor))
  expect((await crm.list(id)).items).toMatchObject([{ verifiedAt: null, verificationSource: null }])
  const updated = await undo(update, 'edit a verified identifier')
  expect((await crm.list(id)).items).toMatchObject([{ id: original.id, verifiedAt, verificationSource: 'fixture' }])
  await redoOk(request, actor, updated, 'edit an identifier')
  expect((await crm.detail(id)).profile.taxId).toBe('DE00999')
  const added = await status(crm.send('POST', identifiers, { companyEntityId: id, ...registration }, undefined, actor), 201)
  const registrationId = (await json<{ id: string }>(added, 201)).id
  const addedLog = await undo(added, 'add a registration')
  expect((await crm.list(id)).total).toBe(1)
  await redoOk(request, actor, addedLog, 'add a registration')
  const secondary = (await crm.list(id)).items.find((row) => row.id === registrationId)!
  const deleted = await status(crm.send('DELETE', `${identifiers}?id=${secondary.id}`, undefined, secondary.updatedAt, actor))
  const removed = await undo(deleted, 'delete a registration')
  expect((await crm.list(id)).total).toBe(2)
  await redoOk(request, actor, removed, 'delete a registration')
  const saved = await crm.list(id)
  const storedState = () => withClient(async (client) => (await client.query(
    `select id, deleted_at from customer_company_identifiers
     where company_entity_id = $1 and tenant_id = $2 and organization_id = $3 order by id`, [id, tenantId, organizationId],
  )).rows)
  const both = await storedState()
  expect(both).toHaveLength(2)
  const deletion = await status(crm.send('DELETE', `${companies}?id=${id}`, undefined, undefined, actor))
  expect(await storedState()).toEqual([])
  const companyLog = await undo(deletion, 'restore company with active and deleted identifiers')
  expect(await storedState()).toEqual(both)
  expect(await crm.list(id)).toEqual(saved)
  await redoOk(request, actor, companyLog, 'delete restored company')
  expect(await storedState()).toEqual([])
})

for (const change of ['adds', 'edits'] as const) {
  test(`TC-CRM-IDENTIFIERS-001 refuses company delete redo after another user ${change} a registration`, async ({ request, actor, crm }) => {
    const id = await crm.create({ identifiers: change === 'adds' ? [] : [registration] })
    const deletion = await status(crm.send('DELETE', `${companies}?id=${id}`, undefined, undefined, actor))
    const logId = await undoOk(request, actor, expectOperation(deletion, 'delete company').undoToken, 'restore company')
    const restored = await crm.detail(id)
    if (change === 'adds') {
      await status(crm.send('POST', identifiers, { companyEntityId: id, ...registration }), 201)
    } else {
      const [row] = (await crm.list(id)).items
      await status(crm.send('PUT', identifiers, { id: row.id, value: 'HRB 192' }, row.updatedAt))
    }
    const saved = await crm.list(id)
    expect(saved.items).toMatchObject([{ value: change === 'adds' ? 'HRB191' : 'HRB192' }])
    await status(redoByLogId(request, actor, logId), 409)
    expect((await crm.detail(id)).company.updatedAt).toBe(restored.company.updatedAt)
    expect(await crm.list(id)).toEqual(saved)
  })
}

test('TC-CRM-IDENTIFIERS-001 reuses the original primary ID when redoing the first company VAT edit', async ({ request, actor, crm }) => {
  const id = await crm.create()
  const vatChange = await status(crm.send('PUT', companies, { id, taxId: 'DE 004' }, undefined, actor))
  const [created] = (await crm.list(id)).items
  expect(created).toMatchObject({ isPrimary: true, type: 'generic_tax', country: null, rawValue: 'DE 004' })
  const log = await undoOk(request, actor, expectOperation(vatChange, 'set VAT').undoToken, 'set VAT')
  expect((await crm.list(id)).total).toBe(0)
  expect((await crm.detail(id)).profile.taxId).toBeNull()
  const replayed = await redoOk(request, actor, log, 'set VAT')
  expect((await crm.list(id)).items).toMatchObject([{ id: created.id, isPrimary: true, rawValue: 'DE 004' }])
  expect((await crm.detail(id)).profile.taxId).toBe('DE 004')
  await undoOk(request, actor, expectId(replayed.undoToken, 'Redo token'), 'undo replayed VAT')
  expect((await crm.list(id)).total).toBe(0)
  expect((await crm.detail(id)).profile.taxId).toBeNull()
})

test('TC-CRM-IDENTIFIERS-001 replays overwriting and clearing a qualified VAT ID without changing its identity', async ({ request, actor, crm }) => {
  test.slow()
  const id = await crm.create({ identifiers: [vat] })
  const [original] = (await crm.list(id)).items
  for (const taxId of ['VAT 009', null]) {
    const command = await status(crm.send('PUT', companies, { id, taxId }, undefined, actor))
    const logId = await undoOk(request, actor, expectOperation(command, 'change VAT').undoToken, 'change VAT')
    const expected = { id: original.id, rawValue: vat.value, country: vat.country, type: vat.type, isPrimary: true }
    expect((await crm.list(id)).items).toMatchObject([expected])
    const replay = await redoOk(request, actor, logId, 'change VAT')
    expect((await crm.detail(id)).profile.taxId).toBe(taxId)
    expect((await crm.list(id)).items).toMatchObject(taxId ? [{ id: original.id, type: 'generic_tax', value: taxId }] : [])
    await undoOk(request, actor, expectId(replay.undoToken, 'Replayed VAT token'), 'second VAT undo')
    expect((await crm.list(id)).items).toMatchObject([expected])
    expect((await crm.detail(id)).profile.taxId).toBe(original.value)
  }
})

test('TC-CRM-IDENTIFIERS-001 refuses a name undo after a different user deletes the company', async ({ request, actor, crm }) => {
  const id = await crm.create({ identifiers: [vat] })
  const changed = await status(crm.send('PUT', companies, { id, displayName: `Revised ${randomUUID()}` }, undefined, actor))
  await status(crm.send('DELETE', `${companies}?id=${id}`))
  await status(undoByToken(request, actor, expectOperation(changed, 'rename').undoToken), 409)
  await status(crm.send('GET', `${companies}/${id}`), 404)
})

test('TC-CRM-IDENTIFIERS-001 refuses undo after an intervening edit or a new child', async ({ request, actor, crm }) => {
  const creation = await crm.postCompany({ identifiers: [vat] }, actor)
  const { id } = await json<{ id: string }>(creation, 201)
  const [row] = (await crm.list(id)).items
  await status(crm.send('POST', identifiers, { ...registration, companyEntityId: id }), 201)
  await status(undoByToken(request, actor, expectOperation(creation, 'create').undoToken), 409)
  const edit = await status(crm.send('PUT', identifiers, { id: row.id, value: 'DE111' }, row.updatedAt, actor))
  const next = await json<{ updatedAt: string }>(edit)
  await status(crm.send('PUT', identifiers, { id: row.id, value: 'DE222' }, next.updatedAt))
  await status(undoByToken(request, actor, expectOperation(edit, 'update').undoToken), 409)
  expect((await crm.detail(id)).profile.taxId).toBe('DE222')
  expect((await crm.list(id)).total).toBe(2)
})

test('TC-CRM-IDENTIFIERS-001 captures a racing child or rejects it when the company disappears', async ({ request, actor, crm }) => {
  const companyEntityId = await crm.create()
  const [deletion, creation] = await Promise.all([
    crm.send('DELETE', `${companies}?id=${companyEntityId}`, undefined, undefined, actor),
    crm.send('POST', identifiers, { ...registration, companyEntityId }),
  ])
  await status(deletion)
  expect([201, 404, 409]).toContain(creation.status())
  await undoOk(request, actor, expectOperation(deletion, 'delete while adding').undoToken, 'delete while adding')
  const restored = await crm.list(companyEntityId)
  if (creation.ok()) {
    const created = await json<{ id: string }>(creation, 201)
    expect(restored.items).toMatchObject([{ id: created.id, rawValue: registration.value }])
  } else expect(restored.total).toBe(0)
})

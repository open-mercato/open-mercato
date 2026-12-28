import { randomUUID } from 'node:crypto'
import { expect, test as base, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { createRandomCurrencyFixture, deleteCurrenciesEntityIfExists } from '@open-mercato/core/helpers/integration/currenciesFixtures'
import { createPipelineFixture, createPipelineStageFixture, deleteEntityByBody } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { deleteGeneralEntityIfExists, expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser, createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { expectOperation, skipIfUndoTestsDisabled, undoByToken, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

export const integrationMeta = { dependsOnModules: ['customers', 'currencies', 'auth', 'directory'] }

const linesPath = '/api/customers/deal-line-items'
const dealsPath = '/api/customers/deals'
const companiesPath = '/api/customers/companies'
const peoplePath = '/api/customers/people'
const currenciesPath = '/api/currencies/currencies'
const tenantsPath = '/api/directory/tenants'

type Money = { amount: string; currencyCode: string }
type Deal = {
  id: string; title: string; updatedAt: string; valueAmount: string | null; valueCurrency: string | null
  valueMode: string; calculatedValue: Money | null
}
type LineResult = {
  id: string; updatedAt: string; dealUpdatedAt: string; valueMode: string; value: Money; calculatedValue: Money | null; replayed: boolean
}
type Line = { id: string; updatedAt: string; name: string; lineTotal: Money; quantity: string; position: number }
type Failure = { code: string; error: string; fieldErrors?: Record<string, string> }
type Fields = Record<string, unknown>
type Actor = { token: string; headers?: Record<string, string> }

async function json<T>(pending: Promise<APIResponse>, status = 200): Promise<T> {
  const response = await pending
  expect(response.status(), await response.text()).toBe(status)
  const body = await readJsonSafe<T>(response)
  expect(body).not.toBeNull()
  return body!
}

const eur = (amount: string): Money => ({ amount, currencyCode: 'EUR' })
const scopeHeaders = (tenantId: string, organizationId: string) => ({
  Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}`,
})

function dealLines(request: APIRequestContext, actor: Actor) {
  const send = (method: string, path: string, data?: unknown, version?: string) => apiRequest(request, method, path, {
    token: actor.token, data, retryTransport: false,
    headers: { ...actor.headers, ...(version ? { [OPTIMISTIC_LOCK_HEADER_NAME]: version } : {}) },
  })
  const deal = async (id: string) => (await json<{ deal: Deal }>(send('GET', `${dealsPath}/${id}?view=lite`))).deal
  return {
    send,
    deal,
    list: (dealId: string) => send('GET', `${linesPath}?dealId=${dealId}`),
    rows: async (dealId: string) => (await json<{ items: Line[] }>(send('GET', `${linesPath}?dealId=${dealId}`))).items,
    input: async (dealId: string, fields: Fields = {}): Promise<Fields> => ({
      dealId, clientMutationId: randomUUID(), expectedDealUpdatedAt: (await deal(dealId)).updatedAt,
      name: 'Implementation', quantity: '1', unitPrice: eur('100'), ...fields,
    }),
    create: (data: Fields) => send('POST', linesPath, data),
    update: (line: { id: string; updatedAt: string }, fields: Fields) => send('PUT', linesPath, { id: line.id, ...fields }, line.updatedAt),
    remove: (line: { id: string; updatedAt: string }) => send('DELETE', `${linesPath}?id=${line.id}`, undefined, line.updatedAt),
    updateDeal: (id: string, version: string, fields: Fields) => send('PUT', dealsPath, { id, ...fields }, version),
  }
}

type LinesApi = ReturnType<typeof dealLines>
type Cleanup = (remove: () => Promise<unknown>) => void

const test = base.extend<{ cleanup: Cleanup; admin: string; api: LinesApi; createDeal: (fields?: Fields, actor?: Actor) => Promise<string> }>({
  cleanup: async ({}, provide) => {
    const pending: Array<() => Promise<unknown>> = []
    try {
      await provide((remove) => { pending.push(remove) })
    } finally {
      for (const remove of pending.reverse()) await remove()
    }
  },
  admin: async ({}, provide) => {
    await provide(await withCredentialIsolatedRequest((auth) => getAuthToken(auth, 'admin')))
  },
  api: async ({ request, admin }, provide) => { await provide(dealLines(request, { token: admin })) },
  createDeal: async ({ request, admin, cleanup }, provide) => {
    await provide(async (fields = {}, actor = { token: admin }) => {
      const { send } = dealLines(request, actor)
      const { id } = await json<{ id: string }>(send('POST', dealsPath, {
        title: `Lines ${randomUUID()}`, valueAmount: '500', valueCurrency: 'EUR', ...fields,
      }), 201)
      cleanup(() => deleteGeneralEntityIfExists(request, actor.token, dealsPath, id, { headers: actor.headers }))
      return expectId(id, 'Deal ID')
    })
  },
})

test('TC-CRM-LINES-001 prices lines exactly and keeps one authority for the deal value', async ({ api, createDeal }) => {
  const dealId = await createDeal()
  expect(await api.deal(dealId)).toMatchObject({ valueMode: 'manual', valueAmount: '500', calculatedValue: null })
  const prices: Array<[Fields, string]> = [
    [{ quantity: '2.5', unitPrice: eur('100.1234') }, '250.3085'],
    [{ quantity: '3', unitPrice: eur('0.3333'), discountType: 'percent', discountPercent: '10' }, '0.8999'],
    [{ unitPrice: eur('0') }, '0'],
    [{ discountType: 'percent', discountPercent: '100' }, '0'],
    [{ quantity: '0.0001', unitPrice: eur('40'), discountType: 'fixed', discountAmount: eur('0.001') }, '0.003'],
  ]
  for (const [fields] of prices) await json(api.create(await api.input(dealId, fields)), 201)
  const listed = await json<{ items: Line[]; total: number; dealUpdatedAt: string }>(api.list(dealId))
  expect(listed.items.map(({ lineTotal }) => lineTotal)).toEqual(prices.map(([, total]) => eur(total)))
  expect(listed.items.map(({ position }) => position)).toEqual([0, 1, 2, 3, 4])
  const manual = await api.deal(dealId)
  expect(manual).toMatchObject({ valueMode: 'manual', valueAmount: '500', calculatedValue: eur('251.2114') })
  expect(listed.dealUpdatedAt).toBe(manual.updatedAt)

  await json(api.updateDeal(dealId, manual.updatedAt, { valueMode: 'line_items' }))
  const calculated = await api.deal(dealId)
  expect(calculated).toMatchObject({ valueMode: 'line_items', valueAmount: '251.2114' })
  expect(await json<Failure>(api.updateDeal(dealId, calculated.updatedAt, { valueMode: 'line_items', valueAmount: '1' }), 400))
    .toMatchObject({ code: 'DEAL_VALUE_IS_CALCULATED', fieldErrors: { valueAmount: expect.any(String) } })
  expect(await json<Failure>(api.updateDeal(dealId, calculated.updatedAt, { valueCurrency: 'USD' }), 400))
    .toMatchObject({ code: 'DEAL_LINES_CURRENCY_MISMATCH', fieldErrors: { valueCurrency: expect.any(String) } })

  for (const line of listed.items) await json(api.remove(line))
  expect(await api.deal(dealId)).toMatchObject({ valueMode: 'line_items', valueAmount: '0', calculatedValue: null })
  await json(api.updateDeal(dealId, (await api.deal(dealId)).updatedAt, { valueAmount: 1250.5 }))
  expect(await api.deal(dealId)).toMatchObject({ valueMode: 'manual', valueAmount: '1250.5' })

  const calculatedId = await createDeal({ valueAmount: undefined, valueMode: 'line_items' })
  expect(await api.deal(calculatedId)).toMatchObject({ valueMode: 'line_items', valueAmount: '0' })
  expect((await api.send('POST', dealsPath, { title: 'Two authorities', valueMode: 'line_items', valueAmount: '5' })).status()).toBe(400)
})

test('TC-CRM-LINES-001 rejects amounts it cannot store and unknown product sources without writing', async ({ api, createDeal }) => {
  const dealId = await createDeal()
  const rejected: Array<[Fields, string | null]> = [
    [{ quantity: '0' }, null],
    [{ quantity: '1.00001' }, null],
    [{ quantity: '1000001' }, null],
    [{ unitPrice: eur('-1') }, null],
    [{ unitPrice: eur('100000000000000') }, null],
    [{ unitPrice: 100 }, null],
    [{ unitPrice: { amount: '1', currencyCode: 'USD' } }, 'DEAL_LINES_CURRENCY_MISMATCH'],
    [{ quantity: '1000000', unitPrice: eur('99999999999999') }, 'DEAL_LINE_TOTAL_TOO_LARGE'],
    [{ discountType: 'percent', discountPercent: '100.0001' }, null],
    [{ discountType: 'percent' }, 'DEAL_LINE_DISCOUNT_INVALID'],
    [{ discountType: 'fixed', discountAmount: eur('100.01') }, 'DEAL_LINE_DISCOUNT_TOO_LARGE'],
    [{ source: 'catalog', productId: randomUUID() }, 'DEAL_LINE_SOURCE_UNAVAILABLE'],
  ]
  const before = await api.deal(dealId)
  for (const [fields, code] of rejected) {
    const failure = await json<Failure>(api.create(await api.input(dealId, fields)), 400)
    if (code) expect(failure).toMatchObject({ code, fieldErrors: expect.any(Object) })
  }
  expect(await api.rows(dealId)).toEqual([])
  expect(await api.deal(dealId)).toEqual(before)
})

test('TC-CRM-LINES-001 requires the reviewed deal version and rejects stale lines', async ({ api, createDeal }) => {
  const dealId = await createDeal()
  const { expectedDealUpdatedAt: _version, ...unversioned } = await api.input(dealId)
  expect(await json<Failure>(api.create(unversioned), 428)).toMatchObject({ code: 'DEAL_VERSION_REQUIRED' })
  const { clientMutationId: _key, ...keyless } = await api.input(dealId)
  await json(api.create(keyless), 400)

  const [first, second] = [await api.input(dealId), await api.input(dealId)]
  const statuses = (await Promise.all([api.create(first), api.create(second)])).map((response) => response.status())
  expect(statuses.sort()).toEqual([201, 409])
  const [line] = await api.rows(dealId)
  const edits = await Promise.all(['2', '3'].map((quantity) => api.update(line, { quantity })))
  expect(edits.map((response) => response.status()).sort()).toEqual([200, 409])
  expect(await json<Failure>(api.remove(line), 409)).toMatchObject({ code: 'optimistic_lock_conflict' })

  const [current] = await api.rows(dealId)
  const { updatedAt } = await api.deal(dealId)
  await json(api.updateDeal(dealId, updatedAt, { description: 'Reviewed again' }))
  await json(api.update(current, { quantity: '7', expectedDealUpdatedAt: updatedAt }), 409)
  expect((await api.send('DELETE', `${linesPath}?id=${current.id}&expectedDealUpdatedAt=${updatedAt}`, undefined, current.updatedAt)).status()).toBe(409)
  await json(api.update(current, { quantity: '7', expectedDealUpdatedAt: (await api.deal(dealId)).updatedAt }))
  expect(await api.rows(dealId)).toMatchObject([{ quantity: '7' }])
})

test('TC-CRM-LINES-001 replays a create once, whatever happened to the line or the deal later', async ({ api, createDeal }) => {
  const dealId = await createDeal()
  const input = await api.input(dealId)
  const attempts = await Promise.all([api.create(input), api.create(input), api.create(input)])
  expect(attempts.map((response) => response.status()).sort()).toEqual([200, 200, 201])
  const [line, ...others] = await api.rows(dealId)
  expect(others).toEqual([])
  const created = await json<LineResult>(api.create(input))
  expect(created).toMatchObject({ id: line.id, replayed: true, calculatedValue: eur('100') })
  expect(await json<Failure>(api.create({ ...input, quantity: '2' }), 409)).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' })

  const edited = await json<LineResult>(api.update(line, { name: 'Edited' }))
  expect(await json(api.create(input))).toEqual(created)
  await json(api.remove(edited))
  await json(api.updateDeal(dealId, (await api.deal(dealId)).updatedAt, { valueCurrency: 'USD' }))
  expect(await json(api.create(input))).toEqual(created)
  expect(await api.rows(dealId)).toEqual([])
})

test('TC-CRM-LINES-001 asks for a usable deal currency and never picks one', async ({ request, admin, api, createDeal, cleanup }) => {
  const dealId = await createDeal({ valueCurrency: undefined })
  const before = await api.deal(dealId)
  const inactive = await createRandomCurrencyFixture(request, admin, { name: 'Retired currency', isActive: false })
  cleanup(() => deleteCurrenciesEntityIfExists(request, admin, currenciesPath, inactive.id))
  async function expectRejected(id: string, code: string) {
    const deal = await api.deal(id)
    const unitPrice = { amount: '100', currencyCode: code === 'DEAL_CURRENCY_UNAVAILABLE' ? inactive.code : 'EUR' }
    expect(await json<Failure>(api.create(await api.input(id, { unitPrice })), 400)).toEqual({
      code, error: expect.any(String), fieldErrors: { valueCurrency: expect.any(String) },
    })
    expect(await api.deal(id)).toEqual(deal)
    expect(await api.rows(id)).toEqual([])
  }
  await expectRejected(dealId, 'DEAL_CURRENCY_REQUIRED')
  await expectRejected(await createDeal({ valueCurrency: 'E1R' }), 'DEAL_CURRENCY_INVALID')
  await expectRejected(await createDeal({ valueCurrency: inactive.code }), 'DEAL_CURRENCY_UNAVAILABLE')

  await json(api.updateDeal(dealId, before.updatedAt, { valueCurrency: 'EUR' }))
  await json(api.updateDeal(dealId, before.updatedAt, { valueCurrency: 'USD' }), 409)
  const saved = await api.deal(dealId)
  expect(saved).toMatchObject({ valueCurrency: 'EUR', valueAmount: '500', valueMode: 'manual' })
  const input = await api.input(dealId)
  await json(api.updateDeal(dealId, saved.updatedAt, { valueCurrency: 'USD' }))
  await json(api.create(input), 409)
  await json(api.create({ ...input, expectedDealUpdatedAt: (await api.deal(dealId)).updatedAt }), 400)
  await json(api.updateDeal(dealId, (await api.deal(dealId)).updatedAt, { valueCurrency: 'EUR' }))
  await json(api.create(await api.input(dealId)), 201)

  const lowercase = await createDeal({ valueCurrency: 'eur' })
  await json(api.create(await api.input(lowercase)), 201)
  expect((await api.deal(lowercase)).calculatedValue).toEqual(eur('100'))
})

test('TC-CRM-LINES-001 undo keeps lines, receipts and the deal value consistent', async ({ request, admin, api, createDeal }) => {
  skipIfUndoTestsDisabled()
  const dealId = await createDeal({ valueCurrency: undefined })
  const version = async () => (await api.deal(dealId)).updatedAt
  const currencyChange = await api.updateDeal(dealId, await version(), { valueCurrency: 'EUR' })
  const input = await api.input(dealId, { valueMode: 'line_items' })
  const created = await api.create(input)
  const line = await json<LineResult>(Promise.resolve(created), 201)
  expect(line).toMatchObject({ valueMode: 'line_items', value: eur('100') })

  const withLine = { deal: await api.deal(dealId), rows: await api.rows(dealId) }
  const incompatible = await undoByToken(request, admin, expectOperation(currencyChange, 'deal currency').undoToken)
  expect(incompatible.status(), await incompatible.text()).toBe(400)
  expect({ deal: await api.deal(dealId), rows: await api.rows(dealId) }).toEqual(withLine)
  await undoOk(request, admin, expectOperation(created, 'line create').undoToken, 'line create')
  expect(await api.rows(dealId)).toEqual([])
  expect(await api.deal(dealId)).toMatchObject({ valueMode: 'manual', valueAmount: '500', calculatedValue: null })

  await json(api.create(await api.input(dealId, { name: 'Support', valueMode: 'line_items' })), 201)
  const before = await api.rows(dealId)
  const removed = await api.send('DELETE', `${dealsPath}?id=${dealId}`, undefined, await version())
  expect(removed.status(), await removed.text()).toBe(200)
  await json(api.list(dealId), 404)
  const stored = () => withClient(async (client) => (await client.query<{ count: number }>(
    `select ((select count(*) from customer_deal_line_items where deal_id = $1)
      + (select count(*) from customer_deal_line_create_receipts where deal_id = $1))::int as count`, [dealId],
  )).rows[0].count)
  expect(await stored()).toBe(0)
  await undoOk(request, admin, expectOperation(removed, 'deal delete').undoToken, 'deal delete')
  expect(await stored()).toBe(4)
  expect(await api.rows(dealId)).toEqual(before)
  expect(await api.deal(dealId)).toMatchObject({ valueMode: 'line_items', valueAmount: '100' })
  expect(await json(api.create(input))).toEqual({ ...line, replayed: true })

  const fresh = await api.send('POST', dealsPath, { title: `Lines ${randomUUID()}`, valueCurrency: 'EUR' })
  const { id } = await json<{ id: string }>(Promise.resolve(fresh), 201)
  try {
    await json(api.create(await api.input(id)), 201)
    const kept = { deal: await api.deal(id), rows: await api.rows(id) }
    const refused = await undoByToken(request, admin, expectOperation(fresh, 'deal create').undoToken)
    expect(refused.status(), await refused.text()).toBe(409)
    expect({ deal: await api.deal(id), rows: await api.rows(id) }).toEqual(kept)
  } finally {
    await deleteGeneralEntityIfExists(request, admin, dealsPath, id)
  }
})

test('TC-CRM-LINES-001 follows deal permissions and hides other organizations and tenants', async ({ request, admin, createDeal, cleanup }) => {
  test.slow()
  const root = await withCredentialIsolatedRequest((auth) => getAuthToken(auth, 'superadmin'))
  const name = `Lines ${randomUUID()}`
  const { id: tenantId } = await json<{ id: string }>(apiRequest(request, 'POST', tenantsPath, { token: root, data: { name } }), 201)
  cleanup(() => deleteGeneralEntityIfExists(request, root, tenantsPath, tenantId))
  const organizationId = await createOrganizationFixture(request, root, { tenantId, name })
  cleanup(() => deleteOrganizationIfExists(request, root, organizationId))
  const sibling = await createMultiOrgAdmin(request, { label: 'lines-sibling', features: ['customers.*'] })
  cleanup(sibling.cleanup)
  expect(sibling.tenantId).not.toBe(tenantId)

  async function owned(actor: Actor, scope: { tenantId: string; organizationId: string }) {
    const { id: currencyId } = await json<{ id: string }>(apiRequest(request, 'POST', currenciesPath, {
      token: root, headers: scopeHeaders(scope.tenantId, scope.organizationId), data: { ...scope, code: 'EUR', name: 'Euro' },
    }), 201)
    cleanup(() => deleteCurrenciesEntityIfExists(request, root, currenciesPath, currencyId, { headers: scopeHeaders(scope.tenantId, scope.organizationId) }))
    const api = dealLines(request, actor)
    const dealId = await createDeal({}, actor)
    const line = await json<LineResult>(api.create(await api.input(dealId)), 201)
    return { api, dealId, line }
  }
  const hidden = [
    await owned({ token: root, headers: scopeHeaders(tenantId, organizationId) }, { tenantId, organizationId }),
    await owned(
      { token: sibling.token, headers: scopeHeaders(sibling.tenantId, sibling.otherOrgId!) },
      { tenantId: sibling.tenantId, organizationId: sibling.otherOrgId! },
    ),
  ]

  async function actor(label: string, features: string[]) {
    const user = await createMinimalRoleUser(request, { label: `lines-${label}`, features })
    cleanup(user.cleanup)
    expect(getTokenContext(user.token)).toEqual(getTokenContext(admin))
    return dealLines(request, { token: user.token })
  }
  const wildcard = await actor('wildcard', ['customers.deals.*'])
  const missing = await json(wildcard.list(randomUUID()), 404)
  for (const { api, dealId, line } of hidden) {
    const input = await api.input(dealId)
    expect(await json(wildcard.list(dealId), 404)).toEqual(missing)
    expect(await json(wildcard.send('GET', `${linesPath}?id=${line.id}`), 404)).toEqual(missing)
    await json(wildcard.create(input), 404)
    await json(wildcard.update(line, { name: 'Taken' }), 404)
    await json(wildcard.remove(line), 404)
    expect(await api.rows(dealId)).toMatchObject([{ id: line.id, name: 'Implementation', updatedAt: line.updatedAt }])
  }
  const home = dealLines(request, { token: sibling.token, headers: scopeHeaders(sibling.tenantId, sibling.homeOrgId) })
  expect(await json(home.list(hidden[1].dealId), 404)).toEqual(missing)
  await json(home.send('GET', `${dealsPath}/${hidden[1].dealId}`), 404)

  const dealId = await createDeal()
  const input = await wildcard.input(dealId)
  const viewer = await actor('viewer', ['customers.deals.view'])
  const denied = await actor('denied', ['customers.people.view'])
  await json(viewer.create(input), 403)
  await json(denied.create(input), 403)
  const line = await json<LineResult>(wildcard.create(input), 201)
  expect(await viewer.rows(dealId)).toMatchObject([{ id: line.id }])
  await json(denied.list(dealId), 403)
  for (const api of [viewer, denied]) {
    await json(api.update(line, { name: 'Changed' }), 403)
    await json(api.remove(line), 403)
    await json(api.updateDeal(dealId, line.dealUpdatedAt, { valueCurrency: 'USD' }), 403)
  }
  await json(wildcard.remove(line))
})

test('TC-CRM-LINES-001 refreshes warm deal lists, totals and maps after line changes', async ({ request, createDeal, cleanup }) => {
  test.slow()
  const root = await withCredentialIsolatedRequest((auth) => getAuthToken(auth, 'superadmin'))
  const { tenantId } = getTokenContext(await withCredentialIsolatedRequest((auth) => getAuthToken(auth, 'admin')))
  const organizationId = await createOrganizationFixture(request, root, { tenantId, name: `Lines ${randomUUID()}` })
  cleanup(() => deleteOrganizationIfExists(request, root, organizationId))
  const actor: Actor = { token: root, headers: scopeHeaders(tenantId, organizationId) }
  const api = dealLines(request, actor)
  await json(api.send('POST', currenciesPath, { tenantId, organizationId, code: 'EUR', name: 'Euro', isBase: true }), 201)
  const { id: companyId } = await json<{ id: string }>(api.send('POST', companiesPath, { displayName: `Lines ${randomUUID()}` }), 201)
  cleanup(() => deleteGeneralEntityIfExists(request, root, companiesPath, companyId, { headers: actor.headers }))
  const { id: personId } = await json<{ id: string }>(api.send('POST', peoplePath, {
    firstName: 'Ada', lastName: 'Lines', displayName: 'Ada Lines',
  }), 201)
  cleanup(() => deleteGeneralEntityIfExists(request, root, peoplePath, personId, { headers: actor.headers }))
  await json(api.send('POST', '/api/customers/addresses', {
    entityId: companyId, addressLine1: 'Main Street 1', city: 'Berlin', country: 'DE', latitude: 52.52, longitude: 13.4, isPrimary: true,
  }), 201)
  const dealId = await createDeal({ companyIds: [companyId], personIds: [personId], status: 'open', valueAmount: undefined, valueMode: 'line_items' }, actor)

  async function amounts() {
    const list = await json<{ items: Array<{ value_amount: string }> }>(api.send('GET', `${dealsPath}?pageSize=20`))
    const summary = await json<{ pipelineValue: { valueExact: string } }>(api.send('GET', `${dealsPath}/summary`))
    const map = await json<{ items: Array<{ id: string; valueAmount: number }> }>(api.send('GET', `${dealsPath}/map`))
    const company = await json<{ kpis: { activeDealsValue: number } }>(api.send('GET', `${companiesPath}/${companyId}`))
    const person = await json<{ deals: Array<{ valueAmount: string }> }>(api.send('GET', `${peoplePath}/${personId}?include=deals`))
    return [
      list.items[0].value_amount, summary.pipelineValue.valueExact,
      map.items.find(({ id }) => id === dealId)?.valueAmount, company.kpis.activeDealsValue, person.deals[0].valueAmount,
      (await api.deal(dealId)).valueAmount,
    ].map(Number)
  }
  const same = (amount: number) => Array.from({ length: 6 }, () => amount)
  expect(await amounts()).toEqual(same(0))
  const line = await json<LineResult>(api.create(await api.input(dealId, { quantity: '2.5' })), 201)
  expect(await amounts()).toEqual(same(250))
  const edited = await json<LineResult>(api.update(line, { discountType: 'percent', discountPercent: '10' }))
  expect(await amounts()).toEqual(same(225))
  await json(api.remove(edited))
  expect(await amounts()).toEqual(same(0))
})

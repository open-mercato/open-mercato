import { test, expect, request as playwrightRequest, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { reportsRowTenantId, tickMaterializeRefresh } from './helpers/schedulerTicks'

/**
 * TC-REPORTS-028: execution behaviour that needs no special app limits
 * (spec `.ai/specs/2026-12-02-reports-execution-tiers-and-preview.md`).
 *
 *  1. `timeZone`: a valid IANA zone runs, an invalid one answers 400.
 *  2. Result cache: a repeat run is served from the cache; a deal update drops it
 *     (data-change subscriber, debounced 30 s per tenant + dataset set).
 *  3. Materialisation: a flat list answers 422; an aggregate is precomputed and served
 *     (`meta.materialized`), follows an `on_change` data update, `refresh` re-enqueues,
 *     a non-materialised report refuses refresh (409), and a `refreshing` row older than
 *     15 minutes is treated as abandoned and refreshed by the worker.
 *  4. Async dedupe: an identical request while a run is in flight joins it; another
 *     timezone does not.
 *  5. Tenant isolation: a user of a second tenant cannot list, read, run or count the report,
 *     nor read its execution.
 *
 * Limits that need a restart with small env values (cost guard, timeouts, 429, export size)
 * are in TC-REPORTS-028b.
 */

type RunBody = {
  status?: string
  mode?: string
  rows?: Array<Record<string, unknown>>
  meta?: Record<string, unknown>
  executionId?: string
  deduplicated?: boolean
  error?: { code?: string }
}
type MaterializationState = { entries: Array<{ id: string; status: string; asOf: string | null; rowCount: number | null }> }

test.describe('TC-REPORTS-028: tiers, cache, materialisation, dedupe, tenants', () => {
  test.describe.configure({ timeout: 240_000, retries: 0 })
  const source = `qa-tier-028-${Date.now().toString(36)}`
  let request: APIRequestContext
  let token = ''
  let folderId = ''
  const reportIds: string[] = []
  const dealIds: string[] = []

  const SRC = () => ({ kind: 'literal', field: 'source', op: 'eq', value: source })
  const sumDefinition = () => ({ type: 'summary', measures: [{ field: 'value_amount', aggregation: 'sum', alias: 'v' }], filters: [SRC()] })

  async function createReport(name: string, definition: Record<string, unknown>): Promise<string> {
    const response = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: { folderId, name: `TC028 ${name} ${source}`, type: definition.type, datasetId: 'customers.deals', definition },
    })
    expect(response.status(), `create ${name}: ${await response.text()}`).toBe(201)
    const id = ((await response.json()) as { id: string }).id
    reportIds.push(id)
    return id
  }

  async function run(id: string, body: Record<string, unknown> = {}, as = token) {
    const response = await apiRequest(request, 'POST', `/api/reports/reports/${id}/run`, { token: as, data: { mode: 'sync', ...body } })
    return { status: response.status(), body: (await response.json().catch(() => ({}))) as RunBody }
  }

  async function updateDealValue(id: string, valueAmount: number) {
    const response = await apiRequest(request, 'PUT', '/api/customers/deals', { token, data: { id, valueAmount } })
    expect(response.ok(), `update deal: ${await response.text()}`).toBe(true)
  }

  const cents = (value: unknown) => Math.round(Number(value) * 100)

  test.beforeAll(async () => {
    request = await playwrightRequest.newContext({ baseURL: process.env.BASE_URL || 'http://localhost:3000' })
    token = await getAuthToken(request)
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
    const items = ((await folders.json()) as { items: Array<{ id: string; kind: string; ownedByViewer?: boolean }> }).items
    folderId = items.find((folder) => folder.kind === 'private' && folder.ownedByViewer)!.id
    for (const [index, valueAmount] of [100, 250].entries()) {
      const response = await apiRequest(request, 'POST', '/api/customers/deals', {
        token,
        data: { title: `TC028 deal ${index}`, source, status: 'open', valueAmount, valueCurrency: 'USD', expectedCloseAt: '2026-03-31T23:30:00Z' },
      })
      expect(response.ok(), `seed deal ${index}`).toBe(true)
      const body = (await response.json()) as { id?: string; dealId?: string }
      dealIds.push((body.id ?? body.dealId) as string)
    }
  })

  test.afterAll(async () => {
    for (const id of reportIds) {
      await apiRequest(request, 'PUT', `/api/reports/reports/${id}/materialization`, { token, data: { policy: null } }).catch(() => undefined)
      await deleteEntityByBody(request, token, '/api/reports/reports', id)
    }
    for (const id of dealIds) await deleteEntityByBody(request, token, '/api/customers/deals', id)
    await request.dispose()
  })

  test('a valid timeZone runs and an invalid one answers 400', async () => {
    const id = await createReport('tz', {
      type: 'grouped',
      fields: ['expected_close_at'],
      groupBy: ['expected_close_at'],
      granularity: { expected_close_at: 'day' },
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [SRC()],
      sort: [],
    })
    // 2026-03-31T23:30Z is 1 April in Warsaw (UTC+2 after the DST switch) and 31 March in UTC.
    const utc = await run(id, { timeZone: 'UTC' })
    expect(utc.status, JSON.stringify(utc.body)).toBe(200)
    const warsaw = await run(id, { timeZone: 'Europe/Warsaw' })
    expect(warsaw.status, JSON.stringify(warsaw.body)).toBe(200)
    const dayOf = (body: RunBody) => String(body.rows?.[0]?.expected_close_at ?? '')
    expect(dayOf(utc.body)).toContain('2026-03-31')
    expect(dayOf(warsaw.body)).toContain('2026-04-01')
    const invalid = await run(id, { timeZone: 'Mars/Olympus_Mons' })
    expect(invalid.status).toBe(400)
  })

  test('the result cache serves a repeat run and a deal update drops it', async () => {
    const id = await createReport('cache', sumDefinition())
    const first = await run(id)
    expect(first.status).toBe(200)
    expect(cents(first.body.rows?.[0]?.v)).toBe(35_000)
    const second = await run(id)
    expect(second.body.meta?.cached, 'repeat run is served from the cache').toBe(true)

    await updateDealValue(dealIds[0], 150)
    // Leading edge of the debounce invalidates at once; a busy window (other suites) waits up to 30 s.
    await expect
      .poll(async () => cents((await run(id)).body.rows?.[0]?.v), { timeout: 45_000, intervals: [1_000, 2_000, 3_000] })
      .toBe(40_000)
  })

  test('materialisation: flat list 422, aggregate served, on_change follows data, refresh, abandoned refresh', async () => {
    const flatId = await createReport('flat', { type: 'flat_list', fields: ['title', 'value_amount'], filters: [SRC()], sort: [] })
    const flat = await apiRequest(request, 'PUT', `/api/reports/reports/${flatId}/materialization`, { token, data: { policy: { refreshPolicy: 'on_change' } } })
    expect(flat.status()).toBe(422)
    expect(JSON.stringify(await flat.json())).toContain('materialization_unsupported')

    const notMaterialized = await apiRequest(request, 'POST', `/api/reports/reports/${flatId}/materialization/refresh`, { token })
    expect(notMaterialized.status()).toBe(409)

    const id = await createReport('mat', sumDefinition())
    const put = await apiRequest(request, 'PUT', `/api/reports/reports/${id}/materialization`, { token, data: { policy: { refreshPolicy: 'on_change' } } })
    expect(put.status(), await put.text()).toBe(200)

    const state = async () => {
      const response = await apiRequest(request, 'GET', `/api/reports/reports/${id}/materialization`, { token })
      return (await response.json()) as MaterializationState
    }
    await expect.poll(async () => (await state()).entries[0]?.status, { timeout: 90_000, intervals: [1_000, 2_000, 5_000] }).toBe('fresh')

    const served = await run(id)
    expect(served.body.meta?.materialized, JSON.stringify(served.body.meta)).toBe(true)
    expect(served.body.meta?.stale).toBe(false)
    const expected = cents(served.body.rows?.[0]?.v)

    // on_change: the data subscriber marks the row due; the refresh tick (60 s) recomputes it.
    await updateDealValue(dealIds[1], 300)
    const target = expected + 5_000
    await expect
      .poll(async () => {
        const body = (await run(id)).body
        return body.meta?.materialized === true ? cents(body.rows?.[0]?.v) : -1
      }, { timeout: 150_000, intervals: [2_000, 5_000] })
      .toBe(target)

    const refresh = await apiRequest(request, 'POST', `/api/reports/reports/${id}/materialization/refresh`, { token })
    expect(refresh.status()).toBe(202)
    await expect.poll(async () => (await state()).entries[0]?.status, { timeout: 90_000, intervals: [1_000, 2_000, 5_000] }).toBe('fresh')

    // A `refreshing` row untouched for over 15 minutes belongs to a dead worker: it is due again.
    const entryId = (await state()).entries[0].id
    const before = (await state()).entries[0].asOf
    await withClient((client) =>
      client.query(
        `update reports_materializations set status = 'refreshing', updated_at = now() - interval '16 minutes', next_refresh_at = now() + interval '1 day' where id = $1`,
        [entryId],
      ),
    )
    // The refresh tick finds it (the ephemeral app runs no scheduler: send the tick it would send).
    await tickMaterializeRefresh(await reportsRowTenantId('reports_materializations', entryId))
    await expect
      .poll(async () => {
        const entry = (await state()).entries[0]
        return entry.status === 'fresh' && entry.asOf !== before
      }, { timeout: 150_000, intervals: [2_000, 5_000] })
      .toBe(true)
  })

  test('an identical async request joins the in-flight run; another timezone does not', async () => {
    const id = await createReport('dedupe', sumDefinition())
    const first = await run(id, { mode: 'async' })
    expect(first.status).toBe(202)
    const executionId = first.body.executionId!
    await expect
      .poll(async () => {
        const response = await apiRequest(request, 'GET', `/api/reports/executions/${executionId}`, { token })
        return ((await response.json()) as { status?: string }).status
      }, { timeout: 60_000 })
      .toMatch(/^(completed|succeeded|done|failed)$/)
    // Put the execution back in flight (a worker still scanning).
    await withClient((client) =>
      client.query(`update reports_executions set status = 'running', started_at = now(), completed_at = null where id = $1`, [executionId]),
    )
    try {
      const joined = await run(id, { mode: 'async' })
      expect(joined.status).toBe(202)
      expect(joined.body.deduplicated).toBe(true)
      expect(joined.body.executionId).toBe(executionId)

      const otherZone = await run(id, { mode: 'async', timeZone: 'Europe/Warsaw' })
      expect(otherZone.status).toBe(202)
      expect(otherZone.body.deduplicated).toBe(false)
      expect(otherZone.body.executionId).not.toBe(executionId)
    } finally {
      await withClient((client) =>
        client.query(`update reports_executions set status = 'completed', completed_at = now() where id = $1`, [executionId]),
      )
    }
  })

  test('a user of a second tenant cannot reach the report or its execution', async () => {
    const id = await createReport('tenant', sumDefinition())
    const asyncRun = await run(id, { mode: 'async' })
    const executionId = asyncRun.body.executionId!

    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = Date.now().toString(36)
    let tenantId: string | null = null
    let orgId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    try {
      const tenant = await apiRequest(request, 'POST', '/api/directory/tenants', { token: superadminToken, data: { name: `QA TC028 tenant ${stamp}` } })
      expect(tenant.status()).toBe(201)
      tenantId = ((await tenant.json()) as { id: string }).id
      orgId = await createOrganizationFixture(request, superadminToken, { name: `QA TC028 org ${stamp}`, tenantId })
      roleId = await createRoleFixture(request, superadminToken, { name: `qa-tc028-${stamp}`, tenantId })
      await setRoleAclFeatures(request, superadminToken, { roleId, features: ['reports.*'], organizations: [orgId] })
      const email = `qa-tc028-${stamp}@example.com`
      userId = await createUserFixture(request, superadminToken, { email, password: 'Secret-pass-028!', organizationId: orgId, roles: [roleId] })
      const foreign = await getAuthToken(request, email, 'Secret-pass-028!')

      const list = await apiRequest(request, 'GET', `/api/reports/reports?pageSize=100&search=${encodeURIComponent(source)}`, { token: foreign })
      expect(list.status()).toBe(200)
      expect(JSON.stringify(await list.json())).not.toContain(id)
      const read = await apiRequest(request, 'GET', `/api/reports/reports?id=${id}&pageSize=1`, { token: foreign })
      expect(read.status()).toBe(200)
      expect(((await read.json()) as { items: unknown[] }).items).toHaveLength(0)
      const foreignRun = await run(id, {}, foreign)
      expect(foreignRun.status).toBe(404)
      const count = await apiRequest(request, 'POST', `/api/reports/reports/${id}/count`, { token: foreign, data: {} })
      expect(count.status()).toBe(404)
      const execution = await apiRequest(request, 'GET', `/api/reports/executions/${executionId}`, { token: foreign })
      expect(execution.status()).toBe(404)
      expect(JSON.stringify(await execution.json().catch(() => ({})))).not.toContain(source)
    } finally {
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, orgId)
    }
  })
})

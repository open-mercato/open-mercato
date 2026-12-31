import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture, createUserFixture, deleteOrganizationIfExists, deleteUserIfExists, setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  createCompanyFixture, createDealFixture, createPipelineFixture, createPipelineStageFixture, deleteEntityByBody, deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { Migration20261226111500_customers_deal_closed_at as CloseDateMigration } from '../migrations/Migration20261226111500_customers_deal_closed_at'

export const integrationMeta = { dependsOnModules: ['customers', 'auth', 'directory'] }

const path = '/api/customers/deals'

type Deal = { closedAt: string | null; updatedAt: string; status: string; closureOutcome: string | null }
type Stats = { actualClosedAt: string | null; closedAt: string; salesCycleDays: number | null; dealRankInQuarter: number | null }
type Summary = { wonThisQuarter: { dealsClosed: number }; winRate: { value: number } }

test('TC-CRM-6745: preserves actual close cycles and excludes historical edits from current metrics', async ({ request }) => {
  test.slow()
  const stamp = randomUUID()
  const admin = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenContext(await getAuthToken(request, 'admin'))
  const organizationId = await createOrganizationFixture(request, admin, { name: `Close dates ${stamp}`, tenantId })
  let userId: string | null = null
  let token = ''
  let companyId: string | null = null
  let pipelineId: string | null = null
  let stageId: string | null = null
  let lostStageId: string | null = null
  let addressId: string | null = null
  const deals: string[] = []
  async function get<Result>(url: string): Promise<Result> {
    const response = await apiRequest(request, 'GET', url, { token })
    expect(response.status(), url).toBe(200)
    return (await readJsonSafe<Result>(response))!
  }
  const readDeal = async (id: string) => (await get<{ deal: Deal }>(`${path}/${id}`)).deal
  async function update(id: string, values: Record<string, unknown>, version?: string) {
    const response = await apiRequest(request, 'PUT', path, {
      token, data: { id, ...values },
      headers: version ? { [OPTIMISTIC_LOCK_HEADER_NAME]: version } : undefined,
    })
    expect(response.status(), 'Update deal').toBe(200)
    return readDeal(id)
  }
  try {
    const email = `crm-close-${stamp}@example.com`
    const password = `Aa1!${stamp}`
    userId = await createUserFixture(request, admin, { email, password, organizationId, roles: [] })
    await setUserAclVisibility(request, admin, { userId, organizations: null, features: ['customers.*', 'sales.reopen'] })
    token = await getAuthToken(request, email, password)
    expect(getTokenContext(token).organizationId).toBe(organizationId)
    companyId = await createCompanyFixture(request, token, `Closed ${stamp}`)
    const address = await apiRequest(request, 'POST', '/api/customers/addresses', {
      token, data: { entityId: companyId, addressLine1: '1 Test Street', city: 'Warszawa', country: 'PL', latitude: 52.1875, longitude: 21, isPrimary: true },
    })
    expect(address.status()).toBe(201)
    addressId = expectId((await readJsonSafe<{ id: string }>(address))?.id, 'address')
    pipelineId = await createPipelineFixture(request, token, { name: `Close ${stamp}` })
    stageId = await createPipelineStageFixture(request, token, { pipelineId, label: 'Discovery', order: 0 })
    const lane = { pipelineId, pipelineStageId: stageId }
    const base = { ...lane, companyIds: [companyId], valueAmount: 100, valueCurrency: 'USD' }
    const create = async (name: string, status: string, currency = 'USD', valueAmount = 100) => {
      const id = await createDealFixture(request, token, { ...base, title: `${name} ${stamp}`, status, valueCurrency: currency, valueAmount })
      deals.push(id)
      return id
    }

    const dealId = await create('Open', 'open')
    expect((await readDeal(dealId)).closedAt).toBeNull()
    const lost = await update(dealId, { ...lane, status: 'lost', lossNotes: 'Budget' })
    expect(lost).toMatchObject({ closureOutcome: 'lost', closedAt: expect.any(String) })
    const won = await update(dealId, { ...lane, status: 'win' }, lost.updatedAt)
    expect(won).toMatchObject({ closureOutcome: 'won', closedAt: lost.closedAt, lossNotes: null })
    const renamed = await update(dealId, { ...lane, title: `Renamed ${stamp}`, status: 'win' }, won.updatedAt)
    expect(renamed.closedAt).toBe(lost.closedAt)
    expect(await get<Summary>(`${path}/summary`)).toMatchObject({ wonThisQuarter: { dealsClosed: 1 }, winRate: { value: 100 } })
    const reopen = await apiRequest(request, 'POST', `${path}/reopen`, {
      token, data: { id: dealId, pipelineStageId: stageId }, headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: renamed.updatedAt },
    })
    expect(reopen.status()).toBe(200)
    expect(await readDeal(dealId)).toMatchObject({ closureOutcome: null, closedAt: null })
    const closed = await update(dealId, { ...lane, status: 'won' })
    expect(Date.parse(closed.closedAt!)).toBeGreaterThan(Date.parse(lost.closedAt!))
    lostStageId = await createPipelineStageFixture(request, token, { pipelineId, label: 'Lost', order: 1 })
    const conflictingMove = await apiRequest(request, 'PUT', path, {
      token, data: { id: dealId, pipelineStageId: lostStageId },
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: closed.updatedAt },
    })
    expect(conflictingMove.status()).toBe(400)
    expect(await readJsonSafe(conflictingMove)).toMatchObject({ code: 'DEAL_OUTCOME_CONFLICT' })
    expect(await readDeal(dealId)).toMatchObject({
      ...lane, status: closed.status, closureOutcome: 'won', closedAt: closed.closedAt, updatedAt: closed.updatedAt,
    })
    const neutralId = await create('Neutral', 'closed')
    expect(await readDeal(neutralId)).toMatchObject({ closedAt: expect.any(String), closureOutcome: null })
    await create('Other currency', 'win', 'EUR', 10000)
    expect(await get<Stats>(`${path}/${dealId}/stats`)).toMatchObject({ dealRankInQuarter: 1, actualClosedAt: closed.closedAt })

    const previousId = await create('Last quarter', 'win')
    const unknownId = await create('Historical', 'win')
    const now = new Date()
    const previousClose = new Date(Date.UTC(now.getUTCFullYear(), Math.floor(now.getUTCMonth() / 3) * 3, 1) - 1000)
    await withClient(async (client) => {
      const result = await client.query(
        `update customer_deals set created_at = $1::timestamptz - interval '720 hours',
         closed_at = case when id = $2 then $1::timestamptz else null end
         where id in ($2, $3) and tenant_id = $4 and organization_id = $5`,
        [previousClose.toISOString(), previousId, unknownId, tenantId, organizationId],
      )
      expect(result.rowCount).toBe(2)
    })
    const previous = await update(previousId, { title: `Previous quarter ${stamp}` })
    const unknown = await update(unknownId, { title: `Unknown date ${stamp}`, status: 'win' })
    expect(previous.closedAt).toBe(previousClose.toISOString())
    expect(unknown.closedAt).toBeNull()
    expect(await get<Stats>(`${path}/${previousId}/stats`)).toMatchObject({
      actualClosedAt: previous.closedAt, salesCycleDays: 30, dealRankInQuarter: null,
    })
    expect(await get<Stats>(`${path}/${unknownId}/stats`)).toMatchObject({
      actualClosedAt: null, closedAt: unknown.updatedAt, salesCycleDays: null, dealRankInQuarter: null,
    })
    expect(await get<Summary>(`${path}/summary`)).toMatchObject({ wonThisQuarter: { dealsClosed: 2 }, winRate: { value: 100 } })
    const query = new URLSearchParams({ companyId, closedAtFrom: previous.closedAt!, closedAtTo: previous.closedAt! })
    const list = await get<{ items: Array<{ id: string; closed_at: string }> }>(`${path}?${query}`)
    expect(list.items.map((row) => row.id)).toEqual([previousId])
    expect(Date.parse(list.items[0].closed_at)).toBe(previousClose.getTime())
    const map = await get<{ items: Array<{ id: string; closedAt: string }> }>(`${path}/map?${query}`)
    expect(map.items.map((row) => row.id)).toEqual([previousId])
    expect(Date.parse(map.items[0].closedAt)).toBe(previousClose.getTime())
    const aggregate = await get<{ perStage: Array<{ count: number }> }>(`${path}/aggregate?${query}`)
    expect(aggregate.perStage.reduce((total, stage) => total + stage.count, 0)).toBe(1)
    const denied = await request.get(`${process.env.BASE_URL?.trim() ?? ''}${path}/${dealId}/stats`)
    expect(denied.status()).toBe(401)
  } finally {
    for (const id of deals) await deleteEntityIfExists(request, token, path, id)
    if (lostStageId) await deleteEntityByBody(request, token, '/api/customers/pipeline-stages', lostStageId)
    if (stageId) await deleteEntityByBody(request, token, '/api/customers/pipeline-stages', stageId)
    if (pipelineId) await deleteEntityByBody(request, token, '/api/customers/pipelines', pipelineId)
    await deleteEntityIfExists(request, token, '/api/customers/addresses', addressId)
    await deleteEntityIfExists(request, token, '/api/customers/companies', companyId)
    await deleteUserIfExists(request, admin, userId)
    await deleteOrganizationIfExists(request, admin, organizationId)
  }
})

test('TC-CRM-6745: upgrades existing deals and retains known dates through rollback and reapplication', async () => {
  await withClient(async (client) => {
    await client.query('begin')
    try {
      await client.query('set local search_path to pg_temp')
      await client.query(`create temporary table customer_deals (
        id uuid primary key, tenant_id uuid not null, organization_id uuid not null,
        status text not null, updated_at timestamptz not null, deleted_at timestamptz
      )`)
      const id = randomUUID()
      await client.query(
        "insert into customer_deals (id, tenant_id, organization_id, status, updated_at) values ($1, $2, $3, 'won', now())",
        [id, randomUUID(), randomUUID()],
      )
      const migrate = async (direction: 'up' | 'down') => {
        const statements: string[] = []
        const migration = Object.create(CloseDateMigration.prototype) as CloseDateMigration
        Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
        migration[direction]()
        for (const statement of statements) await client.query(statement)
      }
      const readDate = async () => {
        const result = await client.query<{ closed_at: Date | null }>('select closed_at from customer_deals where id = $1', [id])
        return result.rows[0].closed_at
      }
      await migrate('up')
      expect(await readDate()).toBeNull()
      const index = await client.query<{ definition: string }>(
        "select pg_get_indexdef('pg_temp.customer_deals_closed_at_idx'::regclass) as definition",
      )
      expect(index.rows[0].definition).toContain('(tenant_id, organization_id, closed_at)')
      expect(index.rows[0].definition).toMatch(/deleted_at IS NULL.*closed_at IS NOT NULL/)
      const closeDate = new Date('2025-02-14T08:30:00Z')
      await client.query('update customer_deals set closed_at = $1 where id = $2', [closeDate, id])
      await migrate('down')
      expect(await readDate()).toEqual(closeDate)
      await migrate('up')
      expect(await readDate()).toEqual(closeDate)
    } finally {
      await client.query('rollback')
    }
  })
})

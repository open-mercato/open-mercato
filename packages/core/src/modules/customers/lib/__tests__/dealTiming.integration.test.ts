import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { loadDealsSummaryQueryRows } from '../dealsSummaryQueries'
import { buildDealTimingSql, fetchScopedTimingDealIds } from '../stuckDeals'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const tenantId = '10000000-0000-4000-8000-000000000001'
const otherTenantId = '10000000-0000-4000-8000-000000000002'
const organizationId = '20000000-0000-4000-8000-000000000001'
const otherOrganizationId = '20000000-0000-4000-8000-000000000002'
const noSettingsOrganizationId = '20000000-0000-4000-8000-000000000003'
const pipelineId = '30000000-0000-4000-8000-000000000001'
const now = new Date('2026-03-10T12:00:00.000Z')

function dealId(number: number): string {
  return `40000000-0000-4000-8000-${number.toString().padStart(12, '0')}`
}

describeWithPostgres('deal timing predicates against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withTmpFs({ '/var/lib/postgresql/data': 'rw' })
      .withEnvironment({ POSTGRES_DB: 'deal_timing', POSTGRES_USER: 'deal_timing', POSTGRES_PASSWORD: 'fixture' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'deal_timing',
      user: 'deal_timing',
      password: 'fixture',
      discovery: { warnWhenNoEntities: false },
    })
    const connection = orm.em.getConnection()
    await connection.execute(`
      CREATE TABLE customer_deals (
        id uuid PRIMARY KEY, tenant_id uuid NOT NULL, organization_id uuid NOT NULL,
        created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL, deleted_at timestamptz,
        status text NOT NULL, expected_close_at timestamptz, closed_at timestamptz, closure_outcome text,
        pipeline_id uuid, pipeline_stage text, pipeline_stage_id uuid,
        value_amount numeric, value_currency text, owner_user_id uuid
      );
      CREATE TABLE customer_settings (
        tenant_id uuid NOT NULL, organization_id uuid NOT NULL, stuck_threshold_days integer,
        UNIQUE (tenant_id, organization_id)
      );
      CREATE TABLE customer_deal_stage_transitions (
        deal_id uuid NOT NULL, tenant_id uuid NOT NULL, organization_id uuid NOT NULL,
        transitioned_at timestamptz NOT NULL, deleted_at timestamptz, is_active boolean NOT NULL
      );`)
    await connection.execute(`
      INSERT INTO customer_settings VALUES (?, ?, 0), (?, ?, 30), (?, ?, 90);`,
    [tenantId, organizationId, tenantId, otherOrganizationId, otherTenantId, organizationId])
    await connection.execute(`
      INSERT INTO customer_deals
        (id, tenant_id, organization_id, created_at, updated_at,
         status, expected_close_at, closure_outcome, deleted_at, pipeline_id)
      SELECT id::uuid, tenant_id::uuid, organization_id::uuid, ?::timestamptz - age * interval '24 hours',
        ?::timestamptz, status, CASE WHEN due_days IS NOT NULL THEN CURRENT_DATE + due_days END,
        outcome, CASE WHEN deleted THEN CURRENT_TIMESTAMP END, pipeline_id::uuid
      FROM (VALUES
        (?, ?, ?, 21, 'open', -1, NULL, false, NULL),
        (?, ?, ?, 14, 'open', 0, NULL, false, NULL),
        (?, ?, ?, 3, 'in_progress', NULL, NULL, false, ?),
        (?, ?, ?, 30, 'open', NULL, NULL, false, NULL),
        (?, ?, ?, 21, 'in_progress', NULL, 'lost', false, NULL),
        (?, ?, ?, 30, 'open', NULL, NULL, false, NULL),
        (?, ?, ?, 30, 'lost', NULL, NULL, false, NULL),
        (?, ?, ?, 21, 'open', NULL, NULL, true, NULL),
        (?, ?, ?, 1, 'open', -1, NULL, false, NULL),
        (?, ?, ?, 1, 'open', -1, 'won', false, NULL),
        (?, ?, ?, 20, 'open', NULL, NULL, false, NULL),
        (?, ?, ?, 31, 'open', NULL, NULL, false, NULL),
        (?, ?, ?, 21, 'open', NULL, NULL, false, NULL),
        (?, ?, ?, 15, 'open', NULL, NULL, false, NULL)
      ) AS fixture(id, tenant_id, organization_id, age, status, due_days, outcome, deleted, pipeline_id)`,
    [
      now.toISOString(), now.toISOString(),
      dealId(1), tenantId, organizationId, dealId(2), tenantId, organizationId,
      dealId(3), tenantId, organizationId, pipelineId, dealId(4), tenantId, organizationId,
      dealId(5), tenantId, organizationId, dealId(6), tenantId, organizationId,
      dealId(7), tenantId, organizationId, dealId(8), tenantId, organizationId,
      dealId(9), tenantId, organizationId, dealId(10), tenantId, organizationId,
      dealId(11), tenantId, otherOrganizationId, dealId(12), tenantId, otherOrganizationId,
      dealId(13), otherTenantId, organizationId, dealId(14), tenantId, noSettingsOrganizationId,
    ])
    await connection.execute(`
      INSERT INTO customer_deal_stage_transitions
        (deal_id, tenant_id, organization_id, transitioned_at, deleted_at, is_active)
      SELECT id::uuid, tenant_id::uuid, organization_id::uuid, ?::timestamptz - age::interval,
             CASE WHEN deleted THEN CURRENT_TIMESTAMP END, active
      FROM (VALUES
        (?, ?, ?, '16 days', false, true),
        (?, ?, ?, '1 day', true, true),
        (?, ?, ?, '1 day', false, false),
        (?, ?, ?, '1 day', false, true),
        (?, ?, ?, '1 day', false, true),
        (?, ?, ?, '14 days', false, true),
        (?, ?, ?, '14 days 0.000001 seconds', false, true)
      ) AS fixture(id, tenant_id, organization_id, age, deleted, active)`,
    [
      now.toISOString(),
      dealId(3), tenantId, organizationId, dealId(3), tenantId, organizationId,
      dealId(4), tenantId, organizationId, dealId(5), otherTenantId, organizationId,
      dealId(5), tenantId, noSettingsOrganizationId, dealId(6), tenantId, organizationId,
      dealId(7), tenantId, organizationId,
    ])
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  async function matchingDeals(mode: 'stuck' | 'attention', groupHistory: boolean, openOnly = false) {
    const organizationIds = [organizationId, otherOrganizationId, noSettingsOrganizationId]
    const timing = buildDealTimingSql({
      mode, now, groupedHistoryScope: groupHistory ? { tenantId, organizationIds } : undefined,
    })
    const rows = await orm.em.getConnection().execute<Array<{ id: string }>>(
      `SELECT customer_deals.id FROM customer_deals
        ${timing.joins}
        WHERE customer_deals.tenant_id = ? AND customer_deals.organization_id IN (?, ?, ?)
          AND customer_deals.deleted_at IS NULL AND (${timing.predicate})
          ${openOnly ? 'AND customer_deals.closure_outcome IS NULL' : ''}
        ORDER BY customer_deals.id`,
      [...timing.joinValues, tenantId, ...organizationIds, ...timing.predicateValues],
    )
    return rows.map((row) => row.id)
  }

  it.each([false, true])('preserves exact stuck results with grouped history %s', async (groupHistory) => {
    await expect(matchingDeals('stuck', groupHistory)).resolves.toEqual([1, 3, 5, 7, 12, 14].map(dealId))
  })

  it('deduplicates overdue and stuck matches, and keeps the summary closure requirement', async () => {
    await expect(matchingDeals('attention', false)).resolves.toEqual([1, 3, 5, 9, 10, 12, 14].map(dealId))
    await expect(matchingDeals('attention', false, true)).resolves.toEqual([1, 3, 9, 12, 14].map(dealId))
  })

  it('uses the bound list candidates and returns a scalar attention count for the selected organization', async () => {
    // The fixed fixture is now historical. The pipeline filter still selects only this deal.
    await expect(fetchScopedTimingDealIds(
      orm.em, { tenantId, organizationIds: [organizationId] }, 'stuck',
      { pipelineIds: [pipelineId], pipelineStageId: '__unassigned', ownerUserIds: [] },
    )).resolves.toEqual([dealId(3)])

    const rows = await loadDealsSummaryQueryRows({
      em: orm.em, tenantId, organizationIds: [noSettingsOrganizationId],
      currentQuarter: { start: now, end: now }, previousQuarter: { start: now, end: now }, seriesStart: now,
    })
    expect(Number(rows.attentionCount)).toBe(1)
  })
})

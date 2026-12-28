/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { CustomerPurchaseApproval } from '../../../../data/entities'
import { Migration20261216091805_customer_groups } from '../../../../migrations/Migration20261216091805_customer_groups'
import {
  andWhere,
  approvalStatusWhere,
  loadApprovalIdPage,
  loadApprovalPageRows,
} from '../../../../lib/approvalListing'
import { serializeApprovalView } from '../../../../lib/approvalResponses'
import { buildPortalApprovalListWhere, type PortalApprovalPrincipal } from '../../../../lib/portalApprovalAccess'
import { readDatabaseNow, toApprovalView } from '../../../../services/customerPurchaseApprovalService'

// Real-Postgres proof of the approval lists' pending-first pagination (spec §5.6, §9): two
// counts and two ordered, limited id queries must give the same order as a full sort, also
// across the page that straddles the pending boundary; a pending row past `expires_at` is
// ranked and filtered as `expired`; a non-decider only pages through their own requests.

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE = 'customer_groups_approval_listing_test'
const TENANT_ID = randomUUID()
const ORG_ID = randomUUID()
const HOUR_MS = 60 * 60 * 1000

type SeedRow = { status: 'pending' | 'approved' | 'rejected' | 'withdrawn' | 'expired'; createdOffsetMs: number; expiresOffsetMs?: number; requesterId?: string }

describeWithPostgres('approval list pagination on PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM | undefined

  function freshEm(): EntityManager {
    if (!orm) throw new Error('[internal] approval listing test ORM is not initialized')
    return orm.em.fork({ clear: true })
  }

  function principal(overrides: Partial<PortalApprovalPrincipal> = {}): PortalApprovalPrincipal {
    return {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      customerEntityId: randomUUID(),
      customerUserId: randomUUID(),
      canDecide: true,
      ...overrides,
    }
  }

  async function seed(owner: PortalApprovalPrincipal, row: SeedRow): Promise<string> {
    const id = randomUUID()
    const policyDecisions = row.status === 'pending' ? 'pending' : row.status === 'approved' ? 'approved' : 'rejected'
    await freshEm().execute(
      `insert into customer_purchase_approvals (
          id, organization_id, tenant_id, customer_id, requested_by_actor_type, requested_by_actor_id,
          subject_type, subject_id, amount_gross_amount, amount_gross_currency_code, amount_gross_currency_decimal_places,
          approval_policy, status, buyer_decision, merchant_decision, withdrawn_reason, decided_at, expires_at, created_at, updated_at
        ) values (
          ?, ?, ?, ?, 'customer_user', ?, 'cart', ?, '100.005', 'USD', 3,
          'merchant', ?, 'not_required', ?, ?, ?,
          now() + (? * interval '1 millisecond'), now() + (? * interval '1 millisecond'), now()
        )`,
      [
        id,
        owner.organizationId,
        owner.tenantId,
        owner.customerEntityId,
        row.requesterId ?? owner.customerUserId,
        randomUUID(),
        row.status,
        row.status === 'withdrawn' || row.status === 'expired' ? 'pending' : policyDecisions,
        row.status === 'withdrawn' ? 'requester' : null,
        row.status === 'pending' ? null : new Date().toISOString(),
        row.expiresOffsetMs ?? 14 * 24 * HOUR_MS,
        row.createdOffsetMs,
      ],
    )
    return id
  }

  async function allPages(where: Record<string, unknown>, pageSize: number) {
    const em = freshEm()
    const databaseNow = await readDatabaseNow(em)
    const first = await loadApprovalIdPage(em, where, databaseNow, 1, pageSize)
    const ids = [...first.ids]
    const pages = Math.ceil(first.total / pageSize)
    for (let page = 2; page <= pages; page += 1) {
      ids.push(...(await loadApprovalIdPage(em, where, databaseNow, page, pageSize)).ids)
    }
    return { ids, total: first.total }
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: DATABASE, POSTGRES_USER: DATABASE, POSTGRES_PASSWORD: DATABASE })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .withStartupTimeout(60_000)
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: DATABASE,
      user: DATABASE,
      password: DATABASE,
      entities: [CustomerPurchaseApproval, MoneyColumns],
      allowGlobalContext: true,
      contextName: 'approval-listing',
      pool: { min: 0, max: 4 },
      driverOptions: { connectionTimeoutMillis: 5_000 },
    })
    const migration = Object.create(Migration20261216091805_customer_groups.prototype) as Migration20261216091805_customer_groups
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
    await migration.up()
    const em = orm.em.fork()
    for (const sql of statements) await em.execute(sql)
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  it('ranks live pending first, then the rest, each newest first, across a page that straddles the boundary', async () => {
    const owner = principal()
    const pending = [
      await seed(owner, { status: 'pending', createdOffsetMs: -5 * HOUR_MS }),
      await seed(owner, { status: 'pending', createdOffsetMs: -4 * HOUR_MS }),
      await seed(owner, { status: 'pending', createdOffsetMs: -3 * HOUR_MS }),
    ]
    const others = [
      await seed(owner, { status: 'approved', createdOffsetMs: -2 * HOUR_MS }),
      await seed(owner, { status: 'rejected', createdOffsetMs: -1 * HOUR_MS }),
      await seed(owner, { status: 'withdrawn', createdOffsetMs: -30 * 60 * 1000 }),
    ]
    const expected = [...pending].reverse().concat([...others].reverse())
    const where = buildPortalApprovalListWhere(owner)

    const em = freshEm()
    const databaseNow = await readDatabaseNow(em)
    const page2 = await loadApprovalIdPage(em, where, databaseNow, 2, 2)
    expect(page2).toEqual({ ids: expected.slice(2, 4), total: 6 })
    await expect(allPages(where, 2)).resolves.toEqual({ ids: expected, total: 6 })
    await expect(allPages(where, 4)).resolves.toEqual({ ids: expected, total: 6 })
    await expect(loadApprovalIdPage(em, where, databaseNow, 9, 2)).resolves.toEqual({ ids: [], total: 6 })

    const rows = await loadApprovalPageRows(em, where, page2.ids, { tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(rows.map((row) => row.id)).toEqual(page2.ids)
    const [firstView] = rows.map((row) => toApprovalView(row, databaseNow))
    expect(firstView.status).toBe('pending')
    expect(serializeApprovalView(firstView).amountGross).toEqual({ amount: '100.005', currencyCode: 'USD' })
  })

  it('ranks and filters a pending row past expires_at as expired', async () => {
    const owner = principal()
    const live = await seed(owner, { status: 'pending', createdOffsetMs: -3 * HOUR_MS })
    const stale = await seed(owner, { status: 'pending', createdOffsetMs: -1 * HOUR_MS, expiresOffsetMs: -10 * 60 * 1000 })
    const expired = await seed(owner, { status: 'expired', createdOffsetMs: -2 * HOUR_MS, expiresOffsetMs: -HOUR_MS })
    const approved = await seed(owner, { status: 'approved', createdOffsetMs: -30 * 60 * 1000 })
    const where = buildPortalApprovalListWhere(owner)

    await expect(allPages(where, 10)).resolves.toEqual({ ids: [live, approved, stale, expired], total: 4 })

    const em = freshEm()
    const databaseNow = await readDatabaseNow(em)
    const onlyPending = await loadApprovalIdPage(em, andWhere(where, approvalStatusWhere('pending', databaseNow)), databaseNow, 1, 10)
    expect(onlyPending).toEqual({ ids: [live], total: 1 })
    const onlyExpired = await loadApprovalIdPage(em, andWhere(where, approvalStatusWhere('expired', databaseNow)), databaseNow, 1, 10)
    expect(onlyExpired).toEqual({ ids: [stale, expired], total: 2 })

    const rows = await loadApprovalPageRows(em, where, [stale], { tenantId: TENANT_ID })
    expect(toApprovalView(rows[0], databaseNow).status).toBe('expired')
  })

  it('pages a non-decider through their own requests only, and never another company\'s', async () => {
    const companyOwner = principal()
    const other = randomUUID()
    const own = [
      await seed(companyOwner, { status: 'pending', createdOffsetMs: -4 * HOUR_MS }),
      await seed(companyOwner, { status: 'approved', createdOffsetMs: -3 * HOUR_MS }),
    ]
    const colleague = await seed(companyOwner, { status: 'pending', createdOffsetMs: -2 * HOUR_MS, requesterId: other })
    const foreign = principal()
    await seed(foreign, { status: 'pending', createdOffsetMs: -HOUR_MS })

    const nonDecider = { ...companyOwner, canDecide: false }
    await expect(allPages(buildPortalApprovalListWhere(nonDecider), 1)).resolves.toEqual({ ids: own, total: 2 })

    const decider = { ...companyOwner, customerUserId: randomUUID(), canDecide: true }
    await expect(allPages(buildPortalApprovalListWhere(decider), 1)).resolves.toEqual({ ids: [colleague, own[0], own[1]], total: 3 })
  })
})

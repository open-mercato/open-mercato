/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import type { StartedTestContainer } from 'testcontainers'
import { MoneyColumns, moneyToColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { restoreMoney, type Money } from '@open-mercato/shared/lib/money'
import {
  CustomerCreditAccount,
  CustomerCreditLedgerEntry,
  CustomerGroup,
  CustomerGroupMembership,
  CustomerGroupTerms,
} from '../../data/entities'

const mockEmitCustomerGroupsEvent = jest.fn(async (..._args: unknown[]) => {})
const mockCreateNotification = jest.fn(async (..._args: unknown[]) => {})
const mockReportTelemetryError = jest.fn()

jest.mock('../../events', () => ({
  emitCustomerGroupsEvent: (...args: unknown[]) => mockEmitCustomerGroupsEvent(...args),
}))

jest.mock('../../lib/creditNotifications', () => ({
  createCreditLimitExceededNotification: (...args: unknown[]) => mockCreateNotification(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
  getTelemetryRuntime: () => null,
}))

import { createCustomerCreditService, type CommerceScope } from '../../services/customerCreditService'
import type { CustomerGroupsService, ResolvedTerms } from '../../services/customerGroupsService'
import handle, { type CreditExposureAuditPayload } from '../credit-exposure-audit.worker'

// Real-Postgres proof of the credit exposure audit (spec §11): a ledger written by the real
// credit service reports zero drift, a same-millisecond tie is not drift, a balance altered
// by SQL is reported (and notified when over the limit), and another organization's ledger
// is never read. Tenant data encryption is off: these ORMs register no encryption subscriber.

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE = 'customer_groups_credit_audit_test'
const TENANT_ID = randomUUID()

const ALWAYS_ALLOWED: CustomerGroupsService = {
  resolveGroups: async () => ({ groupIds: [], groups: [] }),
  resolveTerms: async () => ({ allowPurchaseOnAccount: true }) as unknown as ResolvedTerms,
  resolveAssortmentScope: async () => ({ scope: null, sourceGroupIds: [], sourceCustomerOverrideId: null }),
}

function usd(amount: string, decimalPlaces = 2): Money {
  return restoreMoney({ amount, currencyCode: 'USD', currencyDecimalPlaces: decimalPlaces })
}

function job(scope: CommerceScope): QueuedJob<CreditExposureAuditPayload> {
  return { id: randomUUID(), payload: { scope }, createdAt: new Date().toISOString() } as QueuedJob<CreditExposureAuditPayload>
}

function driftReports(): Array<Record<string, unknown>> {
  return mockReportTelemetryError.mock.calls
    .map(([, options]) => options as { code: string; attributes: Record<string, unknown> })
    .filter((options) => options.code === 'customer_groups.credit_exposure_drift')
    .map((options) => options.attributes)
}

describeWithPostgres('credit-exposure-audit worker on PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM | undefined
  const previousEncryptionToggle = process.env.TENANT_DATA_ENCRYPTION

  function database(): MikroORM {
    if (!orm) throw new Error('[internal] credit audit test ORM is not initialized')
    return orm
  }

  function workerContext() {
    const root = database().em
    return {
      jobId: 'job',
      attemptNumber: 1,
      queueName: 'customer_groups.credit_exposure_audit',
      resolve: <T = unknown>(name: string): T => {
        if (name === 'em') return root as unknown as T
        throw new Error(`[internal] Unexpected service ${name}`)
      },
    }
  }

  beforeAll(async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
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
      entities: [CustomerCreditAccount, CustomerCreditLedgerEntry, CustomerGroup, CustomerGroupMembership, CustomerGroupTerms, MoneyColumns],
      allowGlobalContext: true,
      contextName: 'credit-audit',
      pool: { min: 0, max: 5 },
      driverOptions: { connectionTimeoutMillis: 5_000 },
    })
    await orm.schema.create()
    await orm.em.fork().execute(
      'create table customer_entities (id uuid primary key, tenant_id uuid not null, organization_id uuid not null, kind text not null, deleted_at timestamptz)',
    )
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
      if (previousEncryptionToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = previousEncryptionToggle
    }
  })

  beforeEach(() => {
    mockEmitCustomerGroupsEvent.mockClear()
    mockCreateNotification.mockClear()
    mockReportTelemetryError.mockClear()
  })

  function newScope(): CommerceScope {
    return { tenantId: TENANT_ID, organizationId: randomUUID() }
  }

  async function seedAccount(scope: CommerceScope, creditLimit = usd('1000.00')) {
    const em = database().em.fork()
    const account = em.create(CustomerCreditAccount, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      customerId: randomUUID(),
      currencyCode: creditLimit.currency.code,
      creditLimit: moneyToColumns(creditLimit),
      isOnHold: false,
    })
    await em.flush()
    return account
  }

  function credit(em: EntityManager = database().em.fork()) {
    return createCustomerCreditService(em, ALWAYS_ALLOWED)
  }

  async function reserve(scope: CommerceScope, customerId: string, amount: Money, key = `checkout:${randomUUID()}`) {
    const result = await credit().reserveCredit({
      scope, buyer: { customerId }, amount, sourceType: 'checkout', sourceId: randomUUID(), idempotencyKey: key,
    })
    expect(result.reserved).toBe(true)
    return { key, entryId: result.entry?.entryId ?? '' }
  }

  async function latestEntryId(creditAccountId: string): Promise<string> {
    const rows = await database().em.fork().execute<Array<{ id: string }>>(
      'select id from customer_credit_ledger_entries where credit_account_id = ? order by created_at desc limit 1',
      [creditAccountId],
    )
    return rows[0].id
  }

  it('reports zero drift on a ledger written by reserve, release, settle and adjust', async () => {
    const scope = newScope()
    const account = await seedAccount(scope)
    const customerId = account.customerId
    const first = await reserve(scope, customerId, usd('100.1234', 4))
    await credit().releaseCredit({ scope, reserveIdempotencyKey: first.key, reason: 'test' })
    const second = await reserve(scope, customerId, usd('250.555', 3))
    await credit().settleCredit({
      scope, buyer: { customerId }, amount: usd('50.00'), sourceType: 'payment', sourceId: randomUUID(),
      idempotencyKey: `payment:${randomUUID()}`, reserveIdempotencyKey: second.key,
    })
    await credit().adjustCredit({ scope, buyer: { customerId }, amount: usd('12.34'), note: 'correction', idempotencyKey: `adjust:auto:${randomUUID()}` })
    await credit().adjustCredit({ scope, buyer: { customerId }, amount: usd('-2.5'), note: 'correction', idempotencyKey: `adjust:auto:${randomUUID()}` })
    await seedAccount(scope)

    await handle(job(scope), workerContext() as never)

    expect(driftReports()).toEqual([])
    expect(mockReportTelemetryError).not.toHaveBeenCalled()
    expect(mockCreateNotification).not.toHaveBeenCalled()
    expect(mockEmitCustomerGroupsEvent.mock.calls.map(([eventId]) => eventId)).not.toContain('customer_groups.credit.limit_exceeded')
  }, 60_000)

  it('does not report entries tied at the latest created_at', async () => {
    const scope = newScope()
    const account = await seedAccount(scope)
    const first = await reserve(scope, account.customerId, usd('100.00'))
    const second = await reserve(scope, account.customerId, usd('40.00'))
    const tiedAt = new Date()
    await database().em.fork().execute(
      'update customer_credit_ledger_entries set created_at = ? where id in (?, ?)',
      [tiedAt, first.entryId, second.entryId],
    )

    await handle(job(scope), workerContext() as never)

    expect(driftReports()).toEqual([])
  }, 60_000)

  it('reports an altered balance, notifies only the account over its limit, and never reads another organization', async () => {
    const scope = newScope()
    const otherScope = newScope()
    const underLimit = await seedAccount(scope)
    await reserve(scope, underLimit.customerId, usd('100.00'))
    const overLimit = await seedAccount(scope)
    await reserve(scope, overLimit.customerId, usd('900.00'))
    const otherOrganization = await seedAccount(otherScope)
    await reserve(otherScope, otherOrganization.customerId, usd('10.00'))
    const em = database().em.fork()
    for (const accountId of [underLimit.id, overLimit.id, otherOrganization.id]) {
      await em.execute(
        'update customer_credit_ledger_entries set balance_after_amount = balance_after_amount - 1 where id = ?',
        [await latestEntryId(accountId)],
      )
    }
    await em.execute('update customer_credit_accounts set credit_limit_amount = ? where id = ?', ['500.00', overLimit.id])

    await handle(job(scope), workerContext() as never)

    const reported = driftReports().map((attributes) => attributes.creditAccountId)
    expect(reported.sort()).toEqual([underLimit.id, overLimit.id].sort())
    expect(driftReports().every((attributes) => attributes.organizationId === scope.organizationId)).toBe(true)
    expect(mockCreateNotification).toHaveBeenCalledTimes(1)
    expect(mockCreateNotification.mock.calls[0][2]).toEqual(scope)
    expect(mockCreateNotification.mock.calls[0][3]).toEqual({
      reason: 'audit',
      creditAccountId: overLimit.id,
      customerId: overLimit.customerId,
      currencyCode: 'USD',
      exposure: expect.objectContaining({ amount: '900' }),
      creditLimit: expect.objectContaining({ amount: '500' }),
    })
    expect(mockEmitCustomerGroupsEvent.mock.calls.map(([eventId]) => eventId)).not.toContain('customer_groups.credit.limit_exceeded')
  }, 60_000)
})

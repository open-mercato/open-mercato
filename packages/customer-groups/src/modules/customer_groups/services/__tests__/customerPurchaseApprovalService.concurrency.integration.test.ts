/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { resetKmsServiceForTests } from '@open-mercato/shared/lib/encryption/kms'
import { moneyEquals, restoreMoney, type Money } from '@open-mercato/shared/lib/money'
import { CustomerPurchaseApproval } from '../../data/entities'
import { Migration20261216091805_customer_groups } from '../../migrations/Migration20261216091805_customer_groups'

const mockEmitCustomerGroupsEvent = jest.fn(async (..._args: unknown[]) => {})

jest.mock('../../events', () => ({
  emitCustomerGroupsEvent: (...args: unknown[]) => mockEmitCustomerGroupsEvent(...args),
}))

import {
  createCustomerPurchaseApprovalService,
  DefaultCustomerPurchaseApprovalService,
  emitPendingApprovalEvents,
  isCustomerPurchaseApprovalServiceError,
  type ApprovalActor,
  type CommerceScope,
  type CustomerPurchaseApprovalServiceError,
  type PendingApprovalEvent,
  type RequestApprovalInput,
} from '../customerPurchaseApprovalService'
import type { CustomerGroupsService, ResolvedTerms } from '../customerGroupsService'
import { expirePendingApprovals } from '../../lib/expireApprovals'

// Real-Postgres proof of the approval compare-and-set (spec §6.6, §12, §13): every
// transition is one UPDATE … RETURNING on the database clock and only its winner emits.
// Case (b) is the regression test of the reference's two-step flip, which let a mid-way
// decider emit a second `approval.approved` under policy `both`. Tenant data encryption is
// on with an env-derived key; only ENC_ORG has an encryption map, so case (g) proves the
// decision note is ciphertext at rest and every other organization stays plaintext.

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE = 'customer_groups_approval_service_test'
const PARALLEL = 10
const BOTH_SIDES_ROUNDS = 20
const CASE_TIMEOUT_MS = 120_000
const DAY_MS = 24 * 60 * 60 * 1000
const APPROVAL_ENTITY = 'customer_groups:customer_purchase_approval'
const TENANT_ID = randomUUID()
const ORG_ID = randomUUID()
const ORG_B_ID = randomUUID()
const ENC_ORG_ID = randomUUID()
const SCOPE: CommerceScope = { tenantId: TENANT_ID, organizationId: ORG_ID }
const SCOPE_B: CommerceScope = { tenantId: TENANT_ID, organizationId: ORG_B_ID }
const ENC_SCOPE: CommerceScope = { tenantId: TENANT_ID, organizationId: ENC_ORG_ID }

type Policy = 'buyer' | 'merchant' | 'both'

function termsFor(policy: Policy): ResolvedTerms {
  return {
    priceKindId: null,
    paymentTermsDays: null,
    allowPurchaseOnAccount: false,
    approvalRequiredAbove: null,
    minOrderValue: null,
    approvalPolicy: policy,
    termsCurrencyCode: 'USD',
    allowQuoteRequests: false,
    requiresPoNumber: false,
    sources: {
      priceKindId: null,
      paymentTermsDays: null,
      allowPurchaseOnAccount: null,
      approvalRequiredAbove: null,
      minOrderValue: null,
      approvalPolicy: null,
      termsCurrencyCode: null,
      allowQuoteRequests: null,
      requiresPoNumber: null,
    },
  }
}

function groupsWithPolicy(policy: Policy): CustomerGroupsService {
  return {
    resolveGroups: async () => ({ groupIds: [], groups: [] }),
    resolveTerms: async () => termsFor(policy),
    resolveAssortmentScope: async () => ({ scope: null, sourceGroupIds: [], sourceCustomerOverrideId: null }),
  } as unknown as CustomerGroupsService
}

function serviceFor(em: EntityManager, policy: Policy) {
  return createCustomerPurchaseApprovalService(em, { customerGroupsService: groupsWithPolicy(policy) })
}

function usd(amount: string, decimalPlaces = 2): Money {
  return restoreMoney({ amount, currencyCode: 'USD', currencyDecimalPlaces: decimalPlaces })
}

function emittedIds(): string[] {
  return mockEmitCustomerGroupsEvent.mock.calls.map((call) => String(call[0]))
}

function countOf(eventId: string): number {
  return emittedIds().filter((id) => id === eventId).length
}

function staff(): ApprovalActor {
  return { actorType: 'staff_user', actorId: randomUUID() }
}

describeWithPostgres('customerPurchaseApprovalService on PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM | undefined
  let racePool: MikroORM | undefined
  const savedEnv = {
    toggle: process.env.TENANT_DATA_ENCRYPTION,
    fallbackKey: process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY,
    vaultAddr: process.env.VAULT_ADDR,
  }

  function database(): MikroORM {
    if (!orm) throw new Error('[internal] approval service test ORM is not initialized')
    return orm
  }

  function raceDatabase(): MikroORM {
    if (!racePool) throw new Error('[internal] approval race pool ORM is not initialized')
    return racePool
  }

  function freshEm(): EntityManager {
    return database().em.fork({ clear: true })
  }

  type Buyer = { companyId: string; requester: ApprovalActor; approver: ApprovalActor }

  async function seedBuyer(scope: CommerceScope = SCOPE): Promise<Buyer> {
    const companyId = randomUUID()
    const requesterId = randomUUID()
    const approverId = randomUUID()
    const em = freshEm()
    await em.execute(
      'insert into customer_entities (id, tenant_id, organization_id, kind) values (?, ?, ?, ?)',
      [companyId, scope.tenantId, scope.organizationId, 'company'],
    )
    for (const userId of [requesterId, approverId]) {
      await em.execute(
        'insert into customer_users (id, tenant_id, organization_id, customer_entity_id) values (?, ?, ?, ?)',
        [userId, scope.tenantId, scope.organizationId, companyId],
      )
    }
    return {
      companyId,
      requester: { actorType: 'customer_user', actorId: requesterId, customerEntityId: companyId },
      approver: { actorType: 'customer_user', actorId: approverId, customerEntityId: companyId },
    }
  }

  function requestInput(buyer: Buyer, overrides: Partial<RequestApprovalInput> = {}): RequestApprovalInput {
    return {
      scope: SCOPE,
      buyer: { customerIds: [buyer.companyId] },
      requestedBy: buyer.requester,
      subjectType: 'cart',
      subjectId: randomUUID(),
      amountGross: usd('1250.00'),
      ...overrides,
    }
  }

  async function rawRow(id: string) {
    const rows = await freshEm().execute<Array<Record<string, unknown>>>(
      `select status, buyer_decision, merchant_decision, merchant_decision_note, buyer_decision_note,
              amount_gross_amount::text as amount, amount_gross_currency_code as currency,
              amount_gross_currency_decimal_places as places, expires_at, created_at, (select now()) as db_now
         from customer_purchase_approvals where id = ?`,
      [id],
    )
    expect(rows).toHaveLength(1)
    return rows[0]
  }

  async function errorOf(promise: Promise<unknown>): Promise<CustomerPurchaseApprovalServiceError> {
    const outcome = await promise.then(
      () => null,
      (error: unknown) => error,
    )
    expect(isCustomerPurchaseApprovalServiceError(outcome)).toBe(true)
    return outcome as CustomerPurchaseApprovalServiceError
  }

  beforeAll(async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'customer-groups-approval-integration-secret'
    delete process.env.VAULT_ADDR
    resetKmsServiceForTests()
    registerEntityIds({ customer_groups: { customer_purchase_approval: APPROVAL_ENTITY } })

    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: DATABASE, POSTGRES_USER: DATABASE, POSTGRES_PASSWORD: DATABASE })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .withStartupTimeout(60_000)
      .start()
    const connection = {
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: DATABASE,
      user: DATABASE,
      password: DATABASE,
      entities: [CustomerPurchaseApproval, MoneyColumns],
      allowGlobalContext: true,
      driverOptions: { connectionTimeoutMillis: 5_000 },
    }
    orm = await MikroORM.init({ ...connection, contextName: 'approval-service', pool: { min: 0, max: 10 } })
    const em = orm.em.fork()
    const migration = Object.create(Migration20261216091805_customer_groups.prototype) as Migration20261216091805_customer_groups
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
    await migration.up()
    for (const sql of statements) await em.execute(sql)
    await em.execute(
      'create table customer_entities (id uuid primary key, tenant_id uuid not null, organization_id uuid not null, kind text not null, deleted_at timestamptz)',
    )
    await em.execute(
      'create table customer_users (id uuid primary key, tenant_id uuid not null, organization_id uuid not null, customer_entity_id uuid, deleted_at timestamptz)',
    )
    await em.execute(`create table encryption_maps (
      id uuid primary key,
      entity_id text not null,
      tenant_id uuid null,
      organization_id uuid null,
      fields_json jsonb null,
      is_active boolean not null default true,
      created_at timestamptz not null,
      updated_at timestamptz not null,
      deleted_at timestamptz null
    )`)
    await em.execute(
      `insert into encryption_maps (id, entity_id, tenant_id, organization_id, fields_json, is_active, created_at, updated_at)
       values (?, ?, ?, ?, ?::jsonb, true, now(), now())`,
      [
        randomUUID(),
        APPROVAL_ENTITY,
        TENANT_ID,
        ENC_ORG_ID,
        JSON.stringify([{ field: 'buyer_decision_note' }, { field: 'merchant_decision_note' }]),
      ],
    )
    racePool = await MikroORM.init({ ...connection, contextName: 'approval-service-race', pool: { min: 0, max: PARALLEL + 2 } })
  }, 120_000)

  afterAll(async () => {
    try {
      await racePool?.close(true)
      await orm?.close(true)
    } finally {
      await postgres?.stop()
      for (const [key, value] of [
        ['TENANT_DATA_ENCRYPTION', savedEnv.toggle],
        ['TENANT_DATA_ENCRYPTION_FALLBACK_KEY', savedEnv.fallbackKey],
        ['VAULT_ADDR', savedEnv.vaultAddr],
      ] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      resetKmsServiceForTests()
    }
  })

  beforeEach(() => {
    mockEmitCustomerGroupsEvent.mockClear()
  })

  it('refuses a stale expected version when the other slot commits after the initial read', async () => {
    const buyer = await seedBuyer()
    const service = serviceFor(freshEm(), 'both')
    const { approval } = await service.requestApproval(requestInput(buyer))
    await freshEm().execute(
      "update customer_purchase_approvals set updated_at = '2026-01-01T00:00:00.123456Z' where id = ?",
      [approval.id],
    )
    const snapshot = await service.getApproval({ scope: SCOPE, approvalId: approval.id })
    let releaseDecision = () => {}
    let signalRead = () => {}
    const paused = new Promise<void>((resolve) => { signalRead = resolve })
    const resume = new Promise<void>((resolve) => { releaseDecision = resolve })
    class PausedDecisionService extends DefaultCustomerPurchaseApprovalService {
      protected async encryptNote(scope: CommerceScope, column: string, note: string | null) {
        signalRead()
        await resume
        return super.encryptNote(scope, column, note)
      }
    }
    const delayed = new PausedDecisionService(freshEm(), { customerGroupsService: groupsWithPolicy('both') })
    const outcome = delayed.decideApproval({
      scope: SCOPE, approvalId: approval.id, decision: 'approved', actor: staff(),
      expectedUpdatedAt: snapshot!.updatedAt,
    }).then(() => null, (error: unknown) => error)
    try {
      await paused
      await serviceFor(freshEm(), 'both').decideApproval({
        scope: SCOPE, approvalId: approval.id, decision: 'approved', actor: buyer.approver,
      })
    } finally {
      releaseDecision()
    }
    expect(await outcome).toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
    expect(await rawRow(approval.id)).toMatchObject({ status: 'pending', buyer_decision: 'approved', merchant_decision: 'pending' })
  }, CASE_TIMEOUT_MS)

  it.each(['off', 'another.entity'])('keeps stale tokens additive when locking is disabled by %s', async (setting) => {
    const previousSetting = process.env.OM_OPTIMISTIC_LOCK
    process.env.OM_OPTIMISTIC_LOCK = setting
    try {
      const buyer = await seedBuyer()
      const service = serviceFor(freshEm(), 'merchant')
      const { approval } = await service.requestApproval(requestInput(buyer))
      const decided = await service.decideApproval({
        scope: SCOPE, approvalId: approval.id, decision: 'approved', actor: staff(),
        expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
      })
      expect(decided.status).toBe('approved')
    } finally {
      if (previousSetting === undefined) delete process.env.OM_OPTIMISTIC_LOCK
      else process.env.OM_OPTIMISTIC_LOCK = previousSetting
    }
  }, CASE_TIMEOUT_MS)

  it('matches serialized millisecond versions against PostgreSQL microsecond timestamps', async () => {
    const buyer = await seedBuyer()
    const service = serviceFor(freshEm(), 'merchant')
    const { approval } = await service.requestApproval(requestInput(buyer))
    await freshEm().execute(
      "update customer_purchase_approvals set updated_at = '2026-01-01T00:00:00.123456Z' where id = ?",
      [approval.id],
    )
    const snapshot = await service.getApproval({ scope: SCOPE, approvalId: approval.id })
    const decided = await service.decideApproval({
      scope: SCOPE, approvalId: approval.id, decision: 'approved', actor: staff(),
      expectedUpdatedAt: snapshot!.updatedAt,
    })
    expect(decided.status).toBe('approved')
  }, CASE_TIMEOUT_MS)

  it(`(a) ${PARALLEL} parallel decisions on one slot: one wins, the rest name the winner, one terminal event`, async () => {
    const buyer = await seedBuyer()
    const { approval } = await serviceFor(freshEm(), 'merchant').requestApproval(requestInput(buyer))
    mockEmitCustomerGroupsEvent.mockClear()
    const deciders = Array.from({ length: PARALLEL }, () => staff())

    const outcomes = await Promise.allSettled(
      deciders.map((actor, index) =>
        serviceFor(raceDatabase().em.fork(), 'merchant').decideApproval({
          scope: SCOPE,
          approvalId: approval.id,
          decision: index % 2 === 0 ? 'approved' : 'rejected',
          actor,
        }),
      ),
    )

    const won = outcomes.flatMap((outcome, index) => (outcome.status === 'fulfilled' ? [{ view: outcome.value, actor: deciders[index] }] : []))
    expect(won).toHaveLength(1)
    const [{ view, actor }] = won
    for (const outcome of outcomes) {
      if (outcome.status === 'fulfilled') continue
      expect(isCustomerPurchaseApprovalServiceError(outcome.reason)).toBe(true)
      expect(outcome.reason).toMatchObject({
        code: 'approval_not_pending',
        details: { status: view.status, merchant: { decidedBy: { actorType: 'staff_user', actorId: actor.actorId } } },
      })
    }
    expect(emittedIds()).toEqual([`customer_groups.approval.${view.status}`])
    expect((await rawRow(approval.id)).status).toBe(view.status)
  }, CASE_TIMEOUT_MS)

  it(`(b) policy both, buyer and merchant approving at once, ${BOTH_SIDES_ROUNDS} rounds: approved with exactly one event each`, async () => {
    const buyer = await seedBuyer()
    for (let round = 0; round < BOTH_SIDES_ROUNDS; round += 1) {
      const { approval } = await serviceFor(freshEm(), 'both').requestApproval(requestInput(buyer))
      mockEmitCustomerGroupsEvent.mockClear()

      const outcomes = await Promise.allSettled([
        serviceFor(raceDatabase().em.fork(), 'both').decideApproval({ scope: SCOPE, approvalId: approval.id, decision: 'approved', actor: buyer.approver }),
        serviceFor(raceDatabase().em.fork(), 'both').decideApproval({ scope: SCOPE, approvalId: approval.id, decision: 'approved', actor: staff() }),
      ])

      expect(outcomes.map((outcome) => outcome.status)).toEqual(['fulfilled', 'fulfilled'])
      expect((await rawRow(approval.id)).status).toBe('approved')
      expect(countOf('customer_groups.approval.approved')).toBe(1)
      expect(emittedIds()).toHaveLength(1)
    }
  }, CASE_TIMEOUT_MS)

  it('(c) approve against reject under policy both: rejected and one event', async () => {
    const buyer = await seedBuyer()
    const { approval } = await serviceFor(freshEm(), 'both').requestApproval(requestInput(buyer))
    mockEmitCustomerGroupsEvent.mockClear()

    const outcomes = await Promise.allSettled([
      serviceFor(raceDatabase().em.fork(), 'both').decideApproval({ scope: SCOPE, approvalId: approval.id, decision: 'approved', actor: buyer.approver }),
      serviceFor(raceDatabase().em.fork(), 'both').decideApproval({ scope: SCOPE, approvalId: approval.id, decision: 'rejected', actor: staff() }),
    ])

    expect((await rawRow(approval.id)).status).toBe('rejected')
    expect(emittedIds()).toEqual(['customer_groups.approval.rejected'])
    const [approve, reject] = outcomes
    expect(reject).toMatchObject({ status: 'fulfilled', value: { status: 'rejected' } })
    if (approve.status === 'fulfilled') expect(approve.value.status).toBe('pending')
    else expect(approve.reason).toMatchObject({ code: 'approval_not_pending', details: { status: 'rejected' } })
  }, CASE_TIMEOUT_MS)

  it('(d) a decision against the expiry job at the boundary: exactly one transition lands', async () => {
    const buyer = await seedBuyer()
    for (let round = 0; round < 5; round += 1) {
      const [{ now }] = await freshEm().execute<Array<{ now: Date }>>('select now() as now')
      const expiresAt = new Date(new Date(now).getTime() + 300)
      const { approval } = await serviceFor(freshEm(), 'merchant').requestApproval(requestInput(buyer, { expiresAt }))
      mockEmitCustomerGroupsEvent.mockClear()
      const waitMs = Math.max(0, expiresAt.getTime() - Date.now() - 5)
      await new Promise((resolve) => setTimeout(resolve, waitMs))

      const [decision, sweep] = await Promise.allSettled([
        serviceFor(raceDatabase().em.fork(), 'merchant').decideApproval({ scope: SCOPE, approvalId: approval.id, decision: 'approved', actor: staff() }),
        expirePendingApprovals({ em: raceDatabase().em.fork(), rbac: null, tenantId: TENANT_ID }),
      ])

      const status = (await rawRow(approval.id)).status
      if (decision.status === 'fulfilled') {
        expect(status).toBe('approved')
        expect(emittedIds()).toEqual(['customer_groups.approval.approved'])
      } else {
        expect(decision.reason).toMatchObject({ code: 'approval_not_pending', details: { status: 'expired' } })
        expect(['pending', 'expired']).toContain(status)
        expect(countOf('customer_groups.approval.approved')).toBe(0)
        expect(countOf('customer_groups.approval.expired')).toBeLessThanOrEqual(1)
      }
      expect(sweep.status).toBe('fulfilled')
      await expirePendingApprovals({ em: freshEm(), rbac: null, tenantId: TENANT_ID })
      expect(['approved', 'expired']).toContain((await rawRow(approval.id)).status)
      expect(countOf('customer_groups.approval.approved') + countOf('customer_groups.approval.expired')).toBe(1)
    }
  }, CASE_TIMEOUT_MS)

  describe('(e) concurrent requests for one subject', () => {
    it(`${PARALLEL} standalone requests create one row, one created: true and one requested event`, async () => {
      const buyer = await seedBuyer()
      const input = requestInput(buyer)

      const results = await Promise.all(
        Array.from({ length: PARALLEL }, () => serviceFor(raceDatabase().em.fork(), 'both').requestApproval(input)),
      )

      expect(results.filter((result) => result.created)).toHaveLength(1)
      expect(new Set(results.map((result) => result.approval.id)).size).toBe(1)
      expect(countOf('customer_groups.approval.requested')).toBe(1)
      const rows = await freshEm().execute<Array<{ count: string }>>(
        'select count(*)::text as count from customer_purchase_approvals where subject_id = ?',
        [input.subjectId],
      )
      expect(rows[0].count).toBe('1')
    }, CASE_TIMEOUT_MS)

    it('a losing request inside an outer transaction leaves that transaction usable', async () => {
      const buyer = await seedBuyer()
      const input = requestInput(buyer)
      const marker = randomUUID()

      const outcomes = await Promise.all(
        Array.from({ length: PARALLEL }, (_unused, index) =>
          raceDatabase().em.fork().transactional(async (transaction) => {
            const service = serviceFor(transaction, 'both')
            const result = await service.requestApproval(input)
            await transaction.execute('insert into customer_entities (id, tenant_id, organization_id, kind) values (?, ?, ?, ?)', [
              index === 0 ? marker : randomUUID(),
              TENANT_ID,
              ORG_ID,
              'person',
            ])
            return { result, queued: service.drainPendingEvents() }
          }),
        ),
      )

      expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
      expect(outcomes.filter(({ result }) => result.created)).toHaveLength(1)
      const queued: PendingApprovalEvent[] = outcomes.flatMap(({ queued: events }) => events)
      expect(queued.map((event) => event.eventId)).toEqual(['customer_groups.approval.requested'])
      const markers = await freshEm().execute<Array<{ id: string }>>('select id from customer_entities where id = ?', [marker])
      expect(markers).toHaveLength(1)
    }, CASE_TIMEOUT_MS)
  })

  it('(f) a rolled-back factory decide keeps the row pending and publishes nothing; a committed one emits only on drain', async () => {
    const buyer = await seedBuyer()
    const { approval } = await serviceFor(freshEm(), 'merchant').requestApproval(requestInput(buyer))
    mockEmitCustomerGroupsEvent.mockClear()
    let rolledBackQueue: PendingApprovalEvent[] = []

    await expect(
      freshEm().transactional(async (transaction) => {
        const service = serviceFor(transaction, 'merchant')
        await service.decideApproval({ scope: SCOPE, approvalId: approval.id, decision: 'approved', actor: staff() })
        rolledBackQueue = service.drainPendingEvents()
        throw new Error('caller failed after the decision')
      }),
    ).rejects.toThrow('caller failed after the decision')

    expect(rolledBackQueue.map((event) => event.eventId)).toEqual(['customer_groups.approval.approved'])
    expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
    expect((await rawRow(approval.id)).status).toBe('pending')

    const committed = await freshEm().transactional(async (transaction) => {
      const service = serviceFor(transaction, 'merchant')
      await service.decideApproval({ scope: SCOPE, approvalId: approval.id, decision: 'approved', actor: staff() })
      return service.drainPendingEvents()
    })
    expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
    await emitPendingApprovalEvents(committed, { em: freshEm(), rbac: null })
    expect(emittedIds()).toEqual(['customer_groups.approval.approved'])
    expect(mockEmitCustomerGroupsEvent.mock.calls[0][1]).toMatchObject({ recipientUserIds: [buyer.requester.actorId] })
  }, CASE_TIMEOUT_MS)

  it('(g) stores a decision note as ciphertext for an encrypted scope and returns it decrypted', async () => {
    const buyer = await seedBuyer(ENC_SCOPE)
    const note = 'Rejected: Jane Doe is over budget'
    const service = serviceFor(freshEm(), 'merchant')
    const { approval } = await service.requestApproval(requestInput(buyer, { scope: ENC_SCOPE }))

    await service.decideApproval({ scope: ENC_SCOPE, approvalId: approval.id, decision: 'rejected', actor: staff(), note })

    const stored = String((await rawRow(approval.id)).merchant_decision_note)
    expect(isEncryptedPayloadShape(stored)).toBe(true)
    expect(stored).not.toContain('Jane Doe')
    const reread = await serviceFor(freshEm(), 'merchant').getApproval({ scope: ENC_SCOPE, approvalId: approval.id })
    expect(reread?.merchant.note).toBe(note)

    const plainBuyer = await seedBuyer()
    const plain = await serviceFor(freshEm(), 'merchant').requestApproval(requestInput(plainBuyer))
    await serviceFor(freshEm(), 'merchant').decideApproval({ scope: SCOPE, approvalId: plain.approval.id, decision: 'rejected', actor: staff(), note })
    expect((await rawRow(plain.approval.id)).merchant_decision_note).toBe(note)
  }, CASE_TIMEOUT_MS)

  it('(h) another organization, or a decider of another company, answers approval_not_found', async () => {
    const buyer = await seedBuyer()
    const otherCompany = await seedBuyer()
    const { approval } = await serviceFor(freshEm(), 'both').requestApproval(requestInput(buyer))
    const service = serviceFor(freshEm(), 'both')

    await expect(service.getApproval({ scope: SCOPE_B, approvalId: approval.id })).resolves.toBeNull()
    expect(await errorOf(service.decideApproval({ scope: SCOPE_B, approvalId: approval.id, decision: 'approved', actor: staff() })))
      .toMatchObject({ code: 'approval_not_found' })
    expect(await errorOf(service.withdrawApproval({ scope: SCOPE_B, approvalId: approval.id, actor: buyer.requester })))
      .toMatchObject({ code: 'approval_not_found' })
    const forged = { ...otherCompany.approver, customerEntityId: buyer.companyId }
    expect(await errorOf(service.decideApproval({ scope: SCOPE, approvalId: approval.id, decision: 'approved', actor: forged })))
      .toMatchObject({ code: 'approval_not_found' })
    expect(await errorOf(service.withdrawApproval({ scope: SCOPE, approvalId: approval.id, actor: forged })))
      .toMatchObject({ code: 'approval_not_found' })
    expect((await rawRow(approval.id))).toMatchObject({ status: 'pending', buyer_decision: 'pending', merchant_decision: 'pending' })
  }, CASE_TIMEOUT_MS)

  it('(h2) refuses an expiresAt that is not after the database clock, whatever the application clock says', async () => {
    const buyer = await seedBuyer()
    const [{ now }] = await freshEm().execute<Array<{ now: Date }>>('select now() as now')
    const error = await errorOf(serviceFor(freshEm(), 'both').requestApproval(requestInput(buyer, { expiresAt: new Date(new Date(now).getTime() - 1000) })))
    expect(error).toMatchObject({ code: 'invalid_expires_at' })
    expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
  }, CASE_TIMEOUT_MS)

  it('(i) stores a 3-dp amount exactly in amount_gross_* and reads it back equal', async () => {
    const buyer = await seedBuyer()
    const amount = restoreMoney({ amount: '10.125', currencyCode: 'KWD', currencyDecimalPlaces: 3 })

    const { approval } = await serviceFor(freshEm(), 'buyer').requestApproval(requestInput(buyer, { amountGross: amount }))

    expect(await rawRow(approval.id)).toMatchObject({ amount: '10.125', currency: 'KWD', places: 3 })
    const reread = await serviceFor(freshEm(), 'buyer').getApproval({ scope: SCOPE, approvalId: approval.id })
    expect(reread && moneyEquals(reread.amountGross, amount)).toBe(true)
  }, CASE_TIMEOUT_MS)

  it('(j) a re-request expires a stale pending row and creates a new pending row', async () => {
    const buyer = await seedBuyer()
    const input = requestInput(buyer)
    const stale = await serviceFor(freshEm(), 'both').requestApproval(input)
    await freshEm().execute(`update customer_purchase_approvals set expires_at = now() - interval '1 second' where id = ?`, [stale.approval.id])
    await expect(serviceFor(freshEm(), 'both').getActiveApprovalForSubject({ scope: SCOPE, subjectType: 'cart', subjectId: input.subjectId }))
      .resolves.toBeNull()
    mockEmitCustomerGroupsEvent.mockClear()

    const fresh = await serviceFor(freshEm(), 'both').requestApproval(input)

    expect(fresh.created).toBe(true)
    expect(fresh.approval.id).not.toBe(stale.approval.id)
    expect((await rawRow(stale.approval.id)).status).toBe('expired')
    expect((await rawRow(fresh.approval.id)).status).toBe('pending')
    expect(emittedIds()).toEqual(['customer_groups.approval.expired', 'customer_groups.approval.requested'])
  }, CASE_TIMEOUT_MS)

  it('(k) guards and expiry use the database clock while the application clock is days away', async () => {
    const buyer = await seedBuyer()
    jest.useFakeTimers({
      now: Date.now() + 30 * DAY_MS,
      doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'],
    })
    try {
      const service = serviceFor(freshEm(), 'merchant')
      const { approval } = await service.requestApproval(requestInput(buyer))
      const raw = await rawRow(approval.id)
      const lifetime = new Date(raw.expires_at as Date).getTime() - new Date(raw.db_now as Date).getTime()
      expect(lifetime).toBeGreaterThan(13 * DAY_MS)
      expect(lifetime).toBeLessThanOrEqual(14 * DAY_MS)
      expect(approval.status).toBe('pending')

      const decided = await service.decideApproval({ scope: SCOPE, approvalId: approval.id, decision: 'approved', actor: staff() })
      expect(decided.status).toBe('approved')
    } finally {
      jest.useRealTimers()
    }
  }, CASE_TIMEOUT_MS)
})

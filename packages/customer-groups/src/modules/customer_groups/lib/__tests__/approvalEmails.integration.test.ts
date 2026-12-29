/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { resetKmsServiceForTests } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { restoreMoney } from '@open-mercato/shared/lib/money'
import { CustomerPurchaseApproval, CustomerPurchaseApprovalEmailDelivery } from '../../data/entities'
import { Migration20261216091805_customer_groups } from '../../migrations/Migration20261216091805_customer_groups'
import { Migration20261218185709_customer_groups } from '../../migrations/Migration20261218185709_customer_groups'

const mockEmitCustomerGroupsEvent = jest.fn(async (..._args: unknown[]) => {})
const mockSendEmail = jest.fn(async (_input: { to: string }) => {})
const mockCreateForFeature = jest.fn(async (..._args: unknown[]) => [])

jest.mock('../../events', () => ({
  emitCustomerGroupsEvent: (...args: unknown[]) => mockEmitCustomerGroupsEvent(...args),
}))
jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: (input: { to: string }) => mockSendEmail(input),
}))
jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerUrl', () => ({
  urlForCustomerOrg: async () => 'https://portal.example.com/',
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? '' }),
  loadDictionary: async () => ({}),
}))
jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  isModuleEnabled: (moduleId: string) => ['customer_accounts', 'notifications'].includes(moduleId),
}))

import { createCustomerPurchaseApprovalService, type ApprovalActor, type CommerceScope } from '../../services/customerPurchaseApprovalService'
import type { CustomerGroupsService } from '../../services/customerGroupsService'
import { createApprovalDecidedHandler } from '../approvalDecidedSubscriberHandler'
import { handleApprovalRequested } from '../approvalRequestedSubscriberHandler'
import { createApprovalAudienceCache, NO_PORTAL_RECIPIENT_ID, resolveApprovalPortalRecipientIds } from '../approvalPortalAudience'

// Real-Postgres proof of the approval e-mail delivery ledger (spec §5.6a, §10.2, §13): one
// row per recipient and kind, written after the send; a redelivery sends only to recipients
// without a row; a racing second write is a no-op; a withdrawn request tells nobody; an
// encrypted customer_users.email is decrypted before sending (#8424).

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE = 'customer_groups_approval_emails_test'
const CASE_TIMEOUT_MS = 120_000
const CUSTOMER_USER_ENTITY = 'customer_accounts:customer_user'
const TENANT_ID = randomUUID()
const ORG_ID = randomUUID()
const ORG_B_ID = randomUUID()
const ENC_ORG_ID = randomUUID()
const SCOPE: CommerceScope = { tenantId: TENANT_ID, organizationId: ORG_ID }
const ENC_SCOPE: CommerceScope = { tenantId: TENANT_ID, organizationId: ENC_ORG_ID }

type Policy = 'buyer' | 'merchant' | 'both'
type Buyer = { companyId: string; requester: ApprovalActor; deciders: Array<{ id: string; email: string }> }

function groupsWithPolicy(policy: Policy): CustomerGroupsService {
  return {
    resolveGroups: async () => ({ groupIds: [], groups: [] }),
    resolveTerms: async () => ({ approvalPolicy: policy, approvalRequiredAbove: null, termsCurrencyCode: 'USD', sources: {} }),
    resolveAssortmentScope: async () => ({ scope: null, sourceGroupIds: [], sourceCustomerOverrideId: null }),
  } as unknown as CustomerGroupsService
}

describeWithPostgres('approval e-mails on PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM | undefined
  const savedEnv = {
    toggle: process.env.TENANT_DATA_ENCRYPTION,
    fallbackKey: process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY,
    vaultAddr: process.env.VAULT_ADDR,
  }

  function freshEm(): EntityManager {
    if (!orm) throw new Error('[internal] approval e-mail test ORM is not initialized')
    return orm.em.fork({ clear: true })
  }

  function contextFor(scope: CommerceScope, policy: Policy) {
    const services: Record<string, unknown> = {
      customerPurchaseApprovalServiceFactory: (em: EntityManager) =>
        createCustomerPurchaseApprovalService(em, { customerGroupsService: groupsWithPolicy(policy) }),
      customerRbacService: { userHasAllFeatures: async () => true },
      notificationService: { createForFeature: mockCreateForFeature },
    }
    return {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      resolve: <T,>(name: string): T => {
        if (name === 'em') return freshEm() as T
        if (name in services) return services[name] as T
        const error = new Error(`Could not resolve '${name}'.`)
        error.name = 'AwilixResolutionError'
        throw error
      },
    }
  }

  async function insertCustomerUser(scope: CommerceScope, companyId: string, email: string): Promise<string> {
    const id = randomUUID()
    await freshEm().execute(
      'insert into customer_users (id, tenant_id, organization_id, customer_entity_id, email) values (?, ?, ?, ?, ?)',
      [id, scope.tenantId, scope.organizationId, companyId, email],
    )
    return id
  }

  async function seedBuyer(scope: CommerceScope = SCOPE, deciderCount = 2): Promise<Buyer> {
    const companyId = randomUUID()
    await freshEm().execute(
      'insert into customer_entities (id, tenant_id, organization_id, kind) values (?, ?, ?, ?)',
      [companyId, scope.tenantId, scope.organizationId, 'company'],
    )
    const requesterId = await insertCustomerUser(scope, companyId, `requester-${companyId}@example.com`)
    const deciders: Buyer['deciders'] = []
    for (let index = 0; index < deciderCount; index += 1) {
      const email = `decider-${index}-${companyId}@example.com`
      deciders.push({ id: await insertCustomerUser(scope, companyId, email), email })
    }
    return { companyId, requester: { actorType: 'customer_user', actorId: requesterId, customerEntityId: companyId }, deciders }
  }

  async function requestFor(buyer: Buyer, policy: Policy, scope: CommerceScope = SCOPE) {
    const { approval } = await createCustomerPurchaseApprovalService(freshEm(), { customerGroupsService: groupsWithPolicy(policy) })
      .requestApproval({
        scope,
        buyer: { customerIds: [buyer.companyId] },
        requestedBy: buyer.requester,
        subjectType: 'cart',
        subjectId: randomUUID(),
        amountGross: restoreMoney({ amount: '179.9982', currencyCode: 'USD', currencyDecimalPlaces: 2 }),
      })
    return approval
  }

  function lastPayload(eventId: string, approvalId: string): unknown {
    const call = [...mockEmitCustomerGroupsEvent.mock.calls].reverse()
      .find(([id, payload]) => id === eventId && (payload as { approvalId?: string }).approvalId === approvalId)
    if (!call) throw new Error(`[internal] no ${eventId} event for ${approvalId}`)
    return call[1]
  }

  async function ledgerRows(approvalId: string) {
    return freshEm().execute<Array<{ kind: string; recipient_key: string; organization_id: string }>>(
      'select kind, recipient_key, organization_id from customer_purchase_approval_email_deliveries where approval_id = ? order by recipient_key',
      [approvalId],
    )
  }

  function sentTo(): string[] {
    return mockSendEmail.mock.calls.map(([input]) => input.to).sort()
  }

  async function migrationSql(migrationClass: typeof Migration20261216091805_customer_groups | typeof Migration20261218185709_customer_groups, direction: 'up' | 'down') {
    const migration = Object.create(migrationClass.prototype) as { up(): unknown; down(): unknown }
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
    await migration[direction]()
    return statements
  }

  beforeAll(async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'customer-groups-approval-emails-integration-secret'
    delete process.env.VAULT_ADDR
    resetKmsServiceForTests()
    registerEntityIds({ customer_groups: { customer_purchase_approval: 'customer_groups:customer_purchase_approval' } })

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
      entities: [CustomerPurchaseApproval, CustomerPurchaseApprovalEmailDelivery, MoneyColumns],
      allowGlobalContext: true,
      contextName: 'approval-emails',
      pool: { min: 0, max: 10 },
      driverOptions: { connectionTimeoutMillis: 5_000 },
    })
    const em = orm.em.fork()
    for (const sql of await migrationSql(Migration20261216091805_customer_groups, 'up')) await em.execute(sql)
    for (const sql of await migrationSql(Migration20261218185709_customer_groups, 'up')) await em.execute(sql)
    await em.execute(
      'create table customer_entities (id uuid primary key, tenant_id uuid not null, organization_id uuid not null, kind text not null, deleted_at timestamptz)',
    )
    await em.execute(`create table customer_users (
      id uuid primary key,
      tenant_id uuid not null,
      organization_id uuid not null,
      customer_entity_id uuid,
      email text,
      email_hash text,
      is_active boolean not null default true,
      deleted_at timestamptz
    )`)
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
      [randomUUID(), CUSTOMER_USER_ENTITY, TENANT_ID, ENC_ORG_ID, JSON.stringify([{ field: 'email', hashField: 'email_hash' }])],
    )
  }, 120_000)

  afterAll(async () => {
    try {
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
    jest.clearAllMocks()
    mockSendEmail.mockImplementation(async () => {})
  })

  it('isolates cached portal recipients across database scopes and refreshes grants on the next tick', async () => {
    const companyId = randomUUID()
    const otherCompanyId = randomUUID()
    const otherOrg = { ...SCOPE, organizationId: randomUUID() }
    const otherTenant = { ...SCOPE, tenantId: randomUUID() }
    const allowed = await insertCustomerUser(SCOPE, companyId, 'allowed@example.com')
    const denied = await insertCustomerUser(SCOPE, companyId, 'denied@example.com')
    const otherCompanyUser = await insertCustomerUser(SCOPE, otherCompanyId, 'other-company@example.com')
    const otherOrgUser = await insertCustomerUser(otherOrg, companyId, 'other-org@example.com')
    const otherTenantUser = await insertCustomerUser(otherTenant, companyId, 'other-tenant@example.com')
    const grants = new Set([allowed, otherCompanyUser, otherOrgUser, otherTenantUser])
    const userHasAllFeatures = jest.fn(async (userId: string) => grants.has(userId))
    const rbac = { userHasAllFeatures }
    const cache = createApprovalAudienceCache()
    const facts = { ...SCOPE, customerId: companyId, requestedByActorType: 'staff_user', requestedByActorId: randomUUID() }
    const recipients = (approval: typeof facts) => resolveApprovalPortalRecipientIds({ em: freshEm(), rbac, approval, cache })

    expect(await recipients(facts)).toEqual([allowed])
    expect(await recipients(facts)).toEqual([allowed])
    expect(userHasAllFeatures).toHaveBeenCalledTimes(2)
    expect(userHasAllFeatures).toHaveBeenCalledWith(denied, ['customer_groups.portal.approvals.decide'], SCOPE)
    expect(await recipients({ ...facts, customerId: otherCompanyId })).toEqual([otherCompanyUser])
    expect(await recipients({ ...facts, ...otherOrg })).toEqual([otherOrgUser])
    expect(await recipients({ ...facts, ...otherTenant })).toEqual([otherTenantUser])
    expect(await recipients({ ...facts, organizationId: randomUUID() })).toEqual([NO_PORTAL_RECIPIENT_ID])

    grants.delete(allowed)
    expect(await resolveApprovalPortalRecipientIds({ em: freshEm(), rbac, approval: facts, cache: createApprovalAudienceCache() }))
      .toEqual([NO_PORTAL_RECIPIENT_ID])
    grants.add(denied)
    expect(await resolveApprovalPortalRecipientIds({ em: freshEm(), rbac, approval: facts, cache: createApprovalAudienceCache() }))
      .toEqual([denied])
  }, CASE_TIMEOUT_MS)

  it('sends each decider the requested e-mail once across a redelivery, never the requester', async () => {
    const buyer = await seedBuyer()
    const approval = await requestFor(buyer, 'buyer')
    const payload = lastPayload('customer_groups.approval.requested', approval.id)

    await handleApprovalRequested(payload, contextFor(SCOPE, 'buyer'))
    await handleApprovalRequested(payload, contextFor(SCOPE, 'buyer'))

    expect(sentTo()).toEqual(buyer.deciders.map((decider) => decider.email).sort())
    expect(await ledgerRows(approval.id)).toEqual(
      buyer.deciders.map((decider) => ({ kind: 'requested', recipient_key: decider.id, organization_id: ORG_ID }))
        .sort((left, right) => left.recipient_key.localeCompare(right.recipient_key)),
    )
    expect(mockCreateForFeature).not.toHaveBeenCalled()
  }, CASE_TIMEOUT_MS)

  it('writes one row and throws when one of two sends fails, then the redelivery sends only to the other', async () => {
    const buyer = await seedBuyer()
    const approval = await requestFor(buyer, 'buyer')
    const payload = lastPayload('customer_groups.approval.requested', approval.id)
    const [first, second] = buyer.deciders
    mockSendEmail.mockImplementation(async (input) => {
      if (input.to === second.email) throw new Error('smtp refused')
    })

    await expect(handleApprovalRequested(payload, contextFor(SCOPE, 'buyer'))).rejects.toBeInstanceOf(AggregateError)
    expect((await ledgerRows(approval.id)).map((row) => row.recipient_key)).toEqual([first.id])

    mockSendEmail.mockReset()
    mockSendEmail.mockImplementation(async () => {})
    await handleApprovalRequested(payload, contextFor(SCOPE, 'buyer'))
    expect(sentTo()).toEqual([second.email])
    expect((await ledgerRows(approval.id)).map((row) => row.recipient_key).sort()).toEqual([first.id, second.id].sort())
  }, CASE_TIMEOUT_MS)

  it('sends one e-mail and records one row for concurrent deliveries to one recipient', async () => {
    const buyer = await seedBuyer(SCOPE, 1)
    const approval = await requestFor(buyer, 'buyer')
    await createCustomerPurchaseApprovalService(freshEm(), { customerGroupsService: groupsWithPolicy('buyer') }).decideApproval({
      scope: SCOPE,
      approvalId: approval.id,
      decision: 'approved',
      actor: { actorType: 'customer_user', actorId: buyer.deciders[0].id, customerEntityId: buyer.companyId },
    })
    const payload = lastPayload('customer_groups.approval.approved', approval.id)
    const handle = createApprovalDecidedHandler('approved')
    mockSendEmail.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
    })

    await expect(Promise.all([
      handle(payload, contextFor(SCOPE, 'buyer')),
      handle(payload, contextFor(SCOPE, 'buyer')),
    ])).resolves.toEqual([undefined, undefined])

    expect(mockSendEmail).toHaveBeenCalledTimes(1)
    expect(await ledgerRows(approval.id)).toEqual([
      { kind: 'approved', recipient_key: buyer.requester.actorId, organization_id: ORG_ID },
    ])
  }, CASE_TIMEOUT_MS)

  it('tells nobody about a request withdrawn before the handler runs', async () => {
    const buyer = await seedBuyer()
    const approval = await requestFor(buyer, 'both')
    const payload = lastPayload('customer_groups.approval.requested', approval.id)
    await createCustomerPurchaseApprovalService(freshEm(), { customerGroupsService: groupsWithPolicy('both') })
      .withdrawApproval({ scope: SCOPE, approvalId: approval.id, actor: buyer.requester })

    await handleApprovalRequested(payload, contextFor(SCOPE, 'both'))

    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(mockCreateForFeature).not.toHaveBeenCalled()
    expect(await ledgerRows(approval.id)).toEqual([])
  }, CASE_TIMEOUT_MS)

  it('sends the decided e-mail to the plaintext address of an encrypted customer_users.email', async () => {
    const buyer = await seedBuyer(ENC_SCOPE, 1)
    const plainEmail = `encrypted-${randomUUID()}@example.com`
    const encryption = new TenantDataEncryptionService(freshEm() as never)
    const encrypted = await encryption.encryptEntityPayload(CUSTOMER_USER_ENTITY, { email: plainEmail }, TENANT_ID, ENC_ORG_ID)
    expect(encrypted.email).not.toBe(plainEmail)
    await freshEm().execute('update customer_users set email = ? where id = ?', [encrypted.email, buyer.requester.actorId])

    const approval = await requestFor(buyer, 'buyer', ENC_SCOPE)
    await createCustomerPurchaseApprovalService(freshEm(), { customerGroupsService: groupsWithPolicy('buyer') }).decideApproval({
      scope: ENC_SCOPE,
      approvalId: approval.id,
      decision: 'rejected',
      actor: { actorType: 'customer_user', actorId: buyer.deciders[0].id, customerEntityId: buyer.companyId },
    })

    await createApprovalDecidedHandler('rejected')(lastPayload('customer_groups.approval.rejected', approval.id), contextFor(ENC_SCOPE, 'buyer'))

    expect(sentTo()).toEqual([plainEmail])
    expect(await ledgerRows(approval.id)).toEqual([
      { kind: 'rejected', recipient_key: buyer.requester.actorId, organization_id: ENC_ORG_ID },
    ])
  }, CASE_TIMEOUT_MS)

  it('never picks a customer user of another organization in the same tenant', async () => {
    const buyer = await seedBuyer(SCOPE, 1)
    const strangerEmail = `stranger-${randomUUID()}@example.com`
    await insertCustomerUser({ tenantId: TENANT_ID, organizationId: ORG_B_ID }, buyer.companyId, strangerEmail)
    const approval = await requestFor(buyer, 'buyer')

    await handleApprovalRequested(lastPayload('customer_groups.approval.requested', approval.id), contextFor(SCOPE, 'buyer'))

    expect(sentTo()).toEqual([buyer.deciders[0].email])
  }, CASE_TIMEOUT_MS)

  it('drops the ledger table in the migration down()', async () => {
    const em = freshEm()
    for (const sql of await migrationSql(Migration20261218185709_customer_groups, 'down')) await em.execute(sql)
    const rows = await em.execute<Array<{ present: string | null }>>(
      "select to_regclass('public.customer_purchase_approval_email_deliveries')::text as present",
    )
    expect(rows[0].present).toBeNull()
    const approvals = await em.execute<Array<{ present: string | null }>>(
      "select to_regclass('public.customer_purchase_approvals')::text as present",
    )
    expect(approvals[0].present).toBe('customer_purchase_approvals')
  }, CASE_TIMEOUT_MS)
})

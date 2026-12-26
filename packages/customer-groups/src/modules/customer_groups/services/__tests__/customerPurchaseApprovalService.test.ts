import { moneyEquals, restoreMoney } from '@open-mercato/shared/lib/money'
import {
  BUYER_APPROVER_ID,
  CART_ID,
  COMPANY_ID,
  DAY_MS,
  FakeApprovalEntityManager,
  ORG_ID,
  OTHER_COMPANY_ID,
  OTHER_COMPANY_USER_ID,
  OTHER_ORG_ID,
  PERSON_ID,
  REQUESTER_ID,
  SCOPE,
  STAFF_ID,
  TENANT_ID,
  money,
  termsFor,
  termsWithPolicy,
} from './approvalServiceTestKit'

const mockEmitCustomerGroupsEvent = jest.fn(async (..._args: unknown[]) => {})

jest.mock('../../events', () => ({
  emitCustomerGroupsEvent: (...args: unknown[]) => mockEmitCustomerGroupsEvent(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (
    em: { findOne: (...args: unknown[]) => unknown },
    entity: unknown,
    where: unknown,
    options: unknown,
  ) => em.findOne(entity, where, options),
  findWithDecryption: (
    em: { find: (...args: unknown[]) => unknown },
    entity: unknown,
    where: unknown,
    options: unknown,
  ) => em.find(entity, where, options),
}))

const mockEncryptEntityPayload = jest.fn(async (_entityId: string, payload: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(payload).map(([key, value]) => [key, `enc:${String(value)}`])),
)

jest.mock('@open-mercato/shared/lib/encryption/customFieldValues', () => ({
  resolveTenantEncryptionService: () => ({
    encryptEntityPayload: (...args: [string, Record<string, unknown>]) => mockEncryptEntityPayload(...args),
  }),
}))

import {
  APPROVAL_EXPIRY_CONFIG_MODULE_ID,
  APPROVAL_EXPIRY_CONFIG_NAME,
  CustomerPurchaseApprovalServiceError,
  createCustomerPurchaseApprovalService,
  emitPendingApprovalEvents,
  isCustomerPurchaseApprovalServiceError,
  type ApprovalActor,
  type CustomerPurchaseApprovalServiceDeps,
  type RequestApprovalInput,
} from '../customerPurchaseApprovalService'
import { NO_PORTAL_RECIPIENT_ID, PORTAL_APPROVAL_DECIDE_FEATURE } from '../../lib/approvalPortalAudience'

const REQUESTER: ApprovalActor = { actorType: 'customer_user', actorId: REQUESTER_ID, customerEntityId: COMPANY_ID }
const STAFF: ApprovalActor = { actorType: 'staff_user', actorId: STAFF_ID }

function setup(policy: 'buyer' | 'merchant' | 'both' = 'both', deps: Partial<CustomerPurchaseApprovalServiceDeps> = {}) {
  const em = new FakeApprovalEntityManager()
  em.seedCustomer(PERSON_ID, 'person')
  em.seedCustomer(COMPANY_ID, 'company')
  em.seedCustomer(OTHER_COMPANY_ID, 'company')
  em.seedCustomerUser(REQUESTER_ID, COMPANY_ID)
  em.seedCustomerUser(BUYER_APPROVER_ID, COMPANY_ID)
  em.seedCustomerUser(OTHER_COMPANY_USER_ID, OTHER_COMPANY_ID)
  const customerGroupsService = termsWithPolicy(policy)
  const service = createCustomerPurchaseApprovalService(em.asEntityManager(), {
    customerGroupsService,
    moduleConfigService: null,
    customerRbacService: null,
    ...deps,
  })
  return { em, service, customerGroupsService }
}

function requestInput(overrides: Partial<RequestApprovalInput> = {}): RequestApprovalInput {
  return {
    scope: SCOPE,
    buyer: { customerIds: [PERSON_ID, COMPANY_ID] },
    requestedBy: REQUESTER,
    subjectType: 'cart',
    subjectId: CART_ID,
    amountGross: money('1250.00'),
    ...overrides,
  }
}

function emitted(): Array<{ eventId: string; payload: Record<string, unknown>; options: Record<string, unknown> }> {
  return mockEmitCustomerGroupsEvent.mock.calls.map(([eventId, payload, options]) => ({
    eventId: eventId as string,
    payload: payload as Record<string, unknown>,
    options: options as Record<string, unknown>,
  }))
}

async function expectServiceError(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => null,
    (err: unknown) => err,
  )
  expect(isCustomerPurchaseApprovalServiceError(error)).toBe(true)
  expect((error as CustomerPurchaseApprovalServiceError).code).toBe(code)
  return error as CustomerPurchaseApprovalServiceError
}

beforeEach(() => {
  mockEmitCustomerGroupsEvent.mockClear()
  mockEncryptEntityPayload.mockClear()
})

describe('requestApproval', () => {
  it('creates a pending request on the company with the snapshotted policy and emits approval.requested', async () => {
    const { em, service, customerGroupsService } = setup('both')

    const result = await service.requestApproval(requestInput())

    expect(result.created).toBe(true)
    expect(result.approval).toMatchObject({
      customerId: COMPANY_ID,
      approvalPolicy: 'both',
      status: 'pending',
      requestedBy: { actorType: 'customer_user', actorId: REQUESTER_ID },
      buyer: { decision: 'pending', decidedBy: null, note: null },
      merchant: { decision: 'pending', decidedBy: null, note: null },
      withdrawnReason: null,
      decidedAt: null,
    })
    expect(moneyEquals(result.approval.amountGross, money('1250.00'))).toBe(true)
    expect(customerGroupsService.resolveTerms).toHaveBeenCalledWith({
      customerId: null,
      customerIds: [PERSON_ID, COMPANY_ID],
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect(em.executed.some(({ sql }) => sql.includes('on conflict (tenant_id, subject_type, subject_id) where status = \'pending\' do nothing'))).toBe(true)
    expect(emitted().map(({ eventId }) => eventId)).toEqual(['customer_groups.approval.requested'])
  })

  it.each([
    ['buyer', 'pending', 'not_required'],
    ['merchant', 'not_required', 'pending'],
    ['both', 'pending', 'pending'],
  ] as const)('policy %s starts the slots as %s / %s', async (policy, buyer, merchant) => {
    const { service } = setup(policy)
    const { approval } = await service.requestApproval(requestInput())
    expect(approval.buyer.decision).toBe(buyer)
    expect(approval.merchant.decision).toBe(merchant)
  })

  it('stores the amount exactly at the precision the caller carries', async () => {
    const { em, service } = setup()
    const { approval } = await service.requestApproval(requestInput({ amountGross: money('10.125', 'KWD', 3) }))
    expect(em.rows[0].amountGross).toEqual({ amount: '10.125', currencyCode: 'KWD', currencyDecimalPlaces: 3 })
    expect(moneyEquals(approval.amountGross, money('10.125', 'KWD', 3))).toBe(true)
  })

  it('returns the pending request with created: false and emits nothing on a second request', async () => {
    const { service } = setup()
    const first = await service.requestApproval(requestInput())
    mockEmitCustomerGroupsEvent.mockClear()

    const second = await service.requestApproval(requestInput({ amountGross: money('9999.00') }))

    expect(second.created).toBe(false)
    expect(second.approval.id).toBe(first.approval.id)
    expect(emitted()).toEqual([])
  })

  it('answers created: false when the insert loses the race to a concurrent request', async () => {
    const { em, service } = setup()
    const original = em.execute.bind(em)
    jest.spyOn(em, 'execute').mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('insert into customer_purchase_approvals')) em.seedApproval({ id: '99999999-9999-4999-8999-999999999999' })
      return original(sql, params)
    })

    const result = await service.requestApproval(requestInput())

    expect(result.created).toBe(false)
    expect(result.approval.id).toBe('99999999-9999-4999-8999-999999999999')
    expect(emitted()).toEqual([])
  })

  it('expires a stale pending row of the subject first, emits approval.expired once, and creates a new request', async () => {
    const { em, service } = setup()
    const stale = em.seedApproval({ expiresAt: new Date(em.databaseNow.getTime() - 1000) })

    const result = await service.requestApproval(requestInput())

    expect(result.created).toBe(true)
    expect(result.approval.id).not.toBe(stale.id)
    expect(em.rows.find((row) => row.id === stale.id)?.status).toBe('expired')
    expect(emitted().map(({ eventId, payload }) => [eventId, payload.approvalId])).toEqual([
      ['customer_groups.approval.expired', stale.id],
      ['customer_groups.approval.requested', result.approval.id],
    ])
    expect(emitted()[0].payload.decidedBy).toEqual({ actorType: 'system', actorId: null })
  })

  it('refuses a buyer without a company with invalid_buyer', async () => {
    const { service } = setup()
    await expectServiceError(service.requestApproval(requestInput({ buyer: { customerIds: [PERSON_ID] } })), 'invalid_buyer')
    await expectServiceError(service.requestApproval(requestInput({ buyer: { customerIds: [] } })), 'invalid_buyer')
    expect(emitted()).toEqual([])
  })

  it('refuses a customer user requesting for a company they do not belong to', async () => {
    const { em, service } = setup()
    const forged = { actorType: 'customer_user' as const, actorId: OTHER_COMPANY_USER_ID, customerEntityId: COMPANY_ID }

    await expectServiceError(service.requestApproval(requestInput({ requestedBy: forged })), 'invalid_buyer')
    await expectServiceError(
      service.requestApproval(requestInput({ requestedBy: { ...REQUESTER, actorId: '55555555-5555-4555-8555-000000000000' } })),
      'invalid_buyer',
    )
    expect(em.rows).toEqual([])
    expect(emitted()).toEqual([])
  })

  it('lets a staff user request on behalf of the company', async () => {
    const { service } = setup()
    const { approval, created } = await service.requestApproval(requestInput({ requestedBy: STAFF }))
    expect(created).toBe(true)
    expect(approval.requestedBy).toEqual({ actorType: 'staff_user', actorId: STAFF_ID })
  })

  it('refuses an expiresAt that is not after the database clock', async () => {
    const { em, service } = setup()
    await expectServiceError(service.requestApproval(requestInput({ expiresAt: new Date(em.databaseNow) })), 'invalid_expires_at')
    await expectServiceError(
      service.requestApproval(requestInput({ expiresAt: new Date(em.databaseNow.getTime() - DAY_MS) })),
      'invalid_expires_at',
    )
    expect(em.rows).toEqual([])
  })

  it('retries when the conflicting pending row is gone before the re-read', async () => {
    const { em, service } = setup()
    const original = em.execute.bind(em)
    let inserts = 0
    jest.spyOn(em, 'execute').mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('insert into customer_purchase_approvals')) {
        inserts += 1
        if (inserts === 1) return [] as never
      }
      return original(sql, params)
    })

    const result = await service.requestApproval(requestInput())

    expect(inserts).toBe(2)
    expect(result.created).toBe(true)
    expect(emitted().map(({ eventId }) => eventId)).toEqual(['customer_groups.approval.requested'])
  })

  it('does not see a company of another organization', async () => {
    const { em, service } = setup()
    em.seedCustomer('33333333-3333-4333-8333-888888888888', 'company', OTHER_ORG_ID)
    await expectServiceError(
      service.requestApproval(requestInput({ buyer: { customerIds: ['33333333-3333-4333-8333-888888888888'] } })),
      'invalid_buyer',
    )
  })

  describe('expiry', () => {
    function expiryParam(em: FakeApprovalEntityManager): unknown {
      const insert = em.executed.find(({ sql }) => sql.includes('insert into customer_purchase_approvals'))
      return insert?.params.at(-1)
    }

    it('defaults to 14 days on the database clock without a module config service', async () => {
      const { em, service } = setup()
      const { approval } = await service.requestApproval(requestInput())
      expect(expiryParam(em)).toBe(14)
      expect(new Date(approval.expiresAt).getTime()).toBe(em.databaseNow.getTime() + 14 * DAY_MS)
      const insert = em.executed.find(({ sql }) => sql.includes('insert into customer_purchase_approvals'))
      expect(insert?.sql).toContain("now() + (?::double precision * interval '1 day')")
    })

    it('uses the tenant setting', async () => {
      const getValue = jest.fn(async () => 3)
      const { em, service } = setup('both', { moduleConfigService: { getValue } as never })
      await service.requestApproval(requestInput())
      expect(getValue).toHaveBeenCalledWith(APPROVAL_EXPIRY_CONFIG_MODULE_ID, APPROVAL_EXPIRY_CONFIG_NAME, {
        defaultValue: 14,
        scope: { tenantId: TENANT_ID },
      })
      expect(expiryParam(em)).toBe(3)
    })

    it.each([0, -2, 'abc', null, Number.NaN])('falls back to 14 days for an invalid setting %p', async (value) => {
      const { em, service } = setup('both', { moduleConfigService: { getValue: jest.fn(async () => value) } as never })
      await service.requestApproval(requestInput())
      expect(expiryParam(em)).toBe(14)
    })

    it('lets the caller override expiresAt', async () => {
      const { service } = setup()
      const expiresAt = new Date('2026-12-20T00:00:00.000Z')
      const { approval } = await service.requestApproval(requestInput({ expiresAt }))
      expect(approval.expiresAt).toBe(expiresAt.toISOString())
    })
  })

  it('keeps the slots of a pending request when the group policy changes afterwards', async () => {
    const { em, service, customerGroupsService } = setup('buyer')
    const { approval } = await service.requestApproval(requestInput())
    customerGroupsService.resolveTerms.mockResolvedValue(termsFor('merchant'))
    const reread = await service.getApproval({ scope: SCOPE, approvalId: approval.id })
    expect(reread).toMatchObject({ approvalPolicy: 'buyer', buyer: { decision: 'pending' }, merchant: { decision: 'not_required' } })
    await expectServiceError(
      service.decideApproval({ scope: SCOPE, approvalId: approval.id, decision: 'approved', actor: STAFF }),
      'approval_not_pending',
    )
    expect(em.rows[0].status).toBe('pending')
  })
})

describe('checkRequestEligibility', () => {
  const requester = { actorType: 'customer_user' as const, actorId: REQUESTER_ID }

  it('is eligible for a customer user of the buyer company, with no write and no event', async () => {
    const { em, service } = setup()
    await expect(
      service.checkRequestEligibility!({ scope: SCOPE, buyer: { customerIds: [PERSON_ID, COMPANY_ID] }, requestedBy: requester }),
    ).resolves.toEqual({ eligible: true })
    expect(em.rows).toEqual([])
    expect(emitted()).toEqual([])
  })

  it('answers company_required where requestApproval answers invalid_buyer', async () => {
    const { em, service } = setup()
    const refusals = [
      { buyer: { customerIds: [PERSON_ID] }, requestedBy: requester },
      { buyer: { customerIds: [] }, requestedBy: requester },
      { buyer: { customerIds: [COMPANY_ID] }, requestedBy: { ...requester, actorId: OTHER_COMPANY_USER_ID } },
    ]
    for (const refusal of refusals) {
      await expect(service.checkRequestEligibility!({ scope: SCOPE, ...refusal })).resolves.toEqual({
        eligible: false,
        reason: 'company_required',
      })
      await expectServiceError(
        service.requestApproval(
          requestInput({ buyer: refusal.buyer, requestedBy: { ...refusal.requestedBy, customerEntityId: COMPANY_ID } }),
        ),
        'invalid_buyer',
      )
    }
    expect(em.rows).toEqual([])
    expect(emitted()).toEqual([])
  })
})

describe('reads with derived expiry', () => {
  it('reports a pending row past expires_at as expired and hides it from getActiveApprovalForSubject', async () => {
    const { em, service } = setup()
    const row = em.seedApproval({ expiresAt: new Date(em.databaseNow.getTime() - 1) })

    await expect(service.getApproval({ scope: SCOPE, approvalId: row.id })).resolves.toMatchObject({ status: 'expired' })
    await expect(service.getActiveApprovalForSubject({ scope: SCOPE, subjectType: 'cart', subjectId: CART_ID })).resolves.toBeNull()
    expect(em.rows[0].status).toBe('pending')
  })

  it('uses the database clock, not the application clock', async () => {
    const { em, service } = setup()
    const row = em.seedApproval({ expiresAt: new Date(em.databaseNow.getTime() + 60_000) })
    jest.useFakeTimers({ now: em.databaseNow.getTime() + 30 * DAY_MS })
    try {
      await expect(service.getApproval({ scope: SCOPE, approvalId: row.id })).resolves.toMatchObject({ status: 'pending' })
    } finally {
      jest.useRealTimers()
    }
  })

  it('returns the live pending request for the subject', async () => {
    const { em, service } = setup()
    const row = em.seedApproval()
    await expect(service.getActiveApprovalForSubject({ scope: SCOPE, subjectType: 'cart', subjectId: CART_ID }))
      .resolves.toMatchObject({ id: row.id, status: 'pending' })
  })

  it('does not read another organization', async () => {
    const { em, service } = setup()
    const row = em.seedApproval({ organizationId: OTHER_ORG_ID })
    await expect(service.getApproval({ scope: SCOPE, approvalId: row.id })).resolves.toBeNull()
  })
})

describe('event payloads and the audience', () => {
  it('carries a MoneySnapshot, no currencyCode, scope keys and a non-empty recipient list', async () => {
    const { service } = setup()
    await service.requestApproval(requestInput({ amountGross: money('10.125', 'KWD', 3) }))

    const [{ eventId, payload, options }] = emitted()
    expect(eventId).toBe('customer_groups.approval.requested')
    expect(payload.amountGross).toEqual({ amount: '10.125', currencyCode: 'KWD', currencyDecimalPlaces: 3 })
    expect(moneyEquals(restoreMoney(payload.amountGross as never), money('10.125', 'KWD', 3))).toBe(true)
    expect(payload).not.toHaveProperty('currencyCode')
    expect(payload).not.toHaveProperty('decidedBy')
    expect(payload).toMatchObject({ tenantId: TENANT_ID, organizationId: ORG_ID, customerId: COMPANY_ID, status: 'pending' })
    expect(payload.recipientUserIds).toEqual([REQUESTER_ID])
    expect(options).toEqual({ persistent: true, tenantId: TENANT_ID, organizationId: ORG_ID })
  })

  it('adds company users holding the portal decide feature when the RBAC service is present', async () => {
    const userHasAllFeatures = jest.fn(async (userId: string) => userId === BUYER_APPROVER_ID)
    const { service } = setup('both', { customerRbacService: { userHasAllFeatures } })
    await service.requestApproval(requestInput())

    expect(emitted()[0].payload.recipientUserIds).toEqual([REQUESTER_ID, BUYER_APPROVER_ID])
    expect(userHasAllFeatures).toHaveBeenCalledWith(BUYER_APPROVER_ID, [PORTAL_APPROVAL_DECIDE_FEATURE], SCOPE)
    expect(userHasAllFeatures).not.toHaveBeenCalledWith(OTHER_COMPANY_USER_ID, expect.anything(), expect.anything())
  })

  it('uses the sentinel when nobody qualifies', async () => {
    const { em, service } = setup('merchant')
    em.customerUsers = []
    await service.requestApproval(requestInput({ requestedBy: STAFF }))
    expect(emitted()[0].payload.recipientUserIds).toEqual([NO_PORTAL_RECIPIENT_ID])
  })
})

describe('the factory path: queue and drain', () => {
  it('queues events on a joined transaction, emits nothing, and drains them once', async () => {
    const { em, service } = setup('merchant')
    em.inTransaction = true

    const { approval } = await service.requestApproval(requestInput())
    await service.decideApproval({ scope: SCOPE, approvalId: approval.id, decision: 'approved', actor: STAFF })

    expect(emitted()).toEqual([])
    const drained = service.drainPendingEvents()
    expect(drained.map((event) => event.eventId)).toEqual([
      'customer_groups.approval.requested',
      'customer_groups.approval.approved',
    ])
    expect(drained[0].payload).not.toHaveProperty('recipientUserIds')
    expect(service.drainPendingEvents()).toEqual([])

    await emitPendingApprovalEvents(drained, { em: em.asEntityManager(), rbac: null })
    expect(emitted().map((event) => [event.eventId, event.payload.recipientUserIds])).toEqual([
      ['customer_groups.approval.requested', [REQUESTER_ID]],
      ['customer_groups.approval.approved', [REQUESTER_ID]],
    ])
  })
})

describe('isCustomerPurchaseApprovalServiceError', () => {
  it('recognises the error by name and code, also as a plain object', () => {
    expect(isCustomerPurchaseApprovalServiceError(new CustomerPurchaseApprovalServiceError('approval_not_found', 'x'))).toBe(true)
    expect(isCustomerPurchaseApprovalServiceError({ name: 'CustomerPurchaseApprovalServiceError', code: 'approval_not_pending' })).toBe(true)
    expect(isCustomerPurchaseApprovalServiceError({ name: 'CustomerPurchaseApprovalServiceError', code: 'other' })).toBe(false)
    expect(isCustomerPurchaseApprovalServiceError({ name: 'Error', code: 'approval_not_found' })).toBe(false)
    expect(isCustomerPurchaseApprovalServiceError(null)).toBe(false)
  })
})

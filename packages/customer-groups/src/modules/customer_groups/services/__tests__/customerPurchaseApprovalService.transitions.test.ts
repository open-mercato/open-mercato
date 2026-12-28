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
  CustomerPurchaseApprovalServiceError,
  createCustomerPurchaseApprovalService,
  isCustomerPurchaseApprovalServiceError,
  type ApprovalActor,
  type CustomerPurchaseApprovalServiceDeps,
  type RequestApprovalInput,
} from '../customerPurchaseApprovalService'

const REQUESTER: ApprovalActor = { actorType: 'customer_user', actorId: REQUESTER_ID, customerEntityId: COMPANY_ID }
const BUYER_APPROVER: ApprovalActor = { actorType: 'customer_user', actorId: BUYER_APPROVER_ID, customerEntityId: COMPANY_ID }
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

describe('decideApproval', () => {
  it.each([
    ['buyer', BUYER_APPROVER, 'customer_groups.approval.approved', 'approved'],
    ['merchant', STAFF, 'customer_groups.approval.approved', 'approved'],
  ] as const)('policy %s: one approval approves', async (policy, actor, eventId, status) => {
    const { service } = setup(policy)
    const { approval } = await service.requestApproval(requestInput())
    mockEmitCustomerGroupsEvent.mockClear()

    const decided = await service.decideApproval({ scope: SCOPE, approvalId: approval.id, decision: 'approved', actor })

    expect(decided.status).toBe(status)
    expect(decided.decidedAt).not.toBeNull()
    expect(emitted().map((event) => event.eventId)).toEqual([eventId])
    expect(emitted()[0].payload.decidedBy).toEqual({ actorType: actor.actorType, actorId: actor.actorId })
  })

  it.each([
    ['buyer', STAFF],
    ['merchant', BUYER_APPROVER],
  ] as const)('policy %s: the not_required slot answers approval_not_pending', async (policy, actor) => {
    const { service } = setup(policy)
    const { approval } = await service.requestApproval(requestInput())
    const error = await expectServiceError(
      service.decideApproval({ scope: SCOPE, approvalId: approval.id, decision: 'approved', actor }),
      'approval_not_pending',
    )
    expect(error.details?.status).toBe('pending')
  })

  it.each([
    [BUYER_APPROVER, STAFF],
    [STAFF, BUYER_APPROVER],
  ])('policy both: approvals from both sides in either order approve, and only the second emits', async (first, second) => {
    const { service } = setup('both')
    const { approval } = await service.requestApproval(requestInput())
    mockEmitCustomerGroupsEvent.mockClear()

    const midway = await service.decideApproval({ scope: SCOPE, approvalId: approval.id, decision: 'approved', actor: first })
    expect(midway.status).toBe('pending')
    expect(midway.decidedAt).toBeNull()
    expect(emitted()).toEqual([])

    const final = await service.decideApproval({ scope: SCOPE, approvalId: approval.id, decision: 'approved', actor: second })
    expect(final.status).toBe('approved')
    expect(emitted().map((event) => event.eventId)).toEqual(['customer_groups.approval.approved'])
  })

  it.each([BUYER_APPROVER, STAFF])('policy both: one rejection rejects', async (actor) => {
    const { service } = setup('both')
    const { approval } = await service.requestApproval(requestInput())
    mockEmitCustomerGroupsEvent.mockClear()

    const decided = await service.decideApproval({ scope: SCOPE, approvalId: approval.id, decision: 'rejected', actor })

    expect(decided.status).toBe('rejected')
    expect(emitted().map((event) => event.eventId)).toEqual(['customer_groups.approval.rejected'])
  })

  it('answers approval_not_pending naming the winning decider on a second decision of the same slot', async () => {
    const { service } = setup('merchant')
    const { approval } = await service.requestApproval(requestInput())
    await service.decideApproval({ scope: SCOPE, approvalId: approval.id, decision: 'approved', actor: STAFF })

    const error = await expectServiceError(
      service.decideApproval({
        scope: SCOPE,
        approvalId: approval.id,
        decision: 'rejected',
        actor: { actorType: 'staff_user', actorId: '66666666-6666-4666-8666-000000000001' },
      }),
      'approval_not_pending',
    )
    expect(error.details).toMatchObject({
      status: 'approved',
      buyerDecision: 'not_required',
      merchantDecision: 'approved',
      merchant: { decision: 'approved', decidedBy: { actorType: 'staff_user', actorId: STAFF_ID } },
      buyer: { decision: 'not_required', decidedBy: null, decidedAt: null },
    })
    expect(typeof error.details?.merchant.decidedAt).toBe('string')
  })

  it('refuses the requester deciding their own request', async () => {
    const { service } = setup('buyer')
    const { approval } = await service.requestApproval(requestInput())
    await expectServiceError(
      service.decideApproval({ scope: SCOPE, approvalId: approval.id, decision: 'approved', actor: REQUESTER }),
      'approval_self_decision_forbidden',
    )
  })

  it('answers approval_not_found to a decider of another company, even with a forged customerEntityId', async () => {
    const { em, service } = setup('buyer')
    const { approval } = await service.requestApproval(requestInput())
    await expectServiceError(
      service.decideApproval({
        scope: SCOPE,
        approvalId: approval.id,
        decision: 'approved',
        actor: { actorType: 'customer_user', actorId: OTHER_COMPANY_USER_ID, customerEntityId: COMPANY_ID },
      }),
      'approval_not_found',
    )
    expect(em.rows[0].buyerDecision).toBe('pending')
  })

  it('answers approval_not_found for another organization and an unknown id', async () => {
    const { service } = setup('merchant')
    const { approval } = await service.requestApproval(requestInput())
    await expectServiceError(
      service.decideApproval({ scope: { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID }, approvalId: approval.id, decision: 'approved', actor: STAFF }),
      'approval_not_found',
    )
    await expectServiceError(
      service.decideApproval({ scope: SCOPE, approvalId: '99999999-9999-4999-8999-000000000000', decision: 'approved', actor: STAFF }),
      'approval_not_found',
    )
  })

  it('refuses a decision past expires_at with the derived expired status and deciders in the details', async () => {
    const { em, service } = setup('both')
    const { approval } = await service.requestApproval(requestInput())
    await service.decideApproval({ scope: SCOPE, approvalId: approval.id, decision: 'approved', actor: BUYER_APPROVER })
    em.databaseNow = new Date(em.databaseNow.getTime() + 15 * DAY_MS)
    mockEmitCustomerGroupsEvent.mockClear()

    const error = await expectServiceError(
      service.decideApproval({ scope: SCOPE, approvalId: approval.id, decision: 'approved', actor: STAFF }),
      'approval_not_pending',
    )

    expect(error.details).toMatchObject({
      status: 'expired',
      buyerDecision: 'approved',
      merchantDecision: 'pending',
      buyer: { decidedBy: { actorType: 'customer_user', actorId: BUYER_APPROVER_ID } },
      merchant: { decidedBy: null },
    })
    expect(emitted()).toEqual([])
  })

  it('writes the note encrypted and only through the CAS statement', async () => {
    const { em, service } = setup('merchant')
    const { approval } = await service.requestApproval(requestInput())

    const decided = await service.decideApproval({ scope: SCOPE, approvalId: approval.id, decision: 'rejected', actor: STAFF, note: 'Over budget' })

    expect(mockEncryptEntityPayload).toHaveBeenCalledWith(
      'customer_groups:customer_purchase_approval',
      { merchant_decision_note: 'Over budget' },
      TENANT_ID,
      ORG_ID,
      expect.objectContaining({ em: expect.anything() }),
    )
    const decide = em.executed.find(({ sql }) => sql.includes('set merchant_decision = ?'))
    expect(decide?.params).toContain('enc:Over budget')
    expect(decide?.params).not.toContain('Over budget')
    expect(decide?.sql).toContain('expires_at > now()')
    expect(decide?.sql).toContain("merchant_decision = 'pending'")
    expect(decided.merchant.note).toBe('enc:Over budget')
  })
})

describe('withdrawApproval', () => {
  it('lets the requester withdraw and emits approval.withdrawn', async () => {
    const { service } = setup()
    const { approval } = await service.requestApproval(requestInput())
    mockEmitCustomerGroupsEvent.mockClear()

    const withdrawn = await service.withdrawApproval({ scope: SCOPE, approvalId: approval.id, actor: REQUESTER })

    expect(withdrawn).toMatchObject({ status: 'withdrawn', withdrawnReason: 'requester' })
    expect(emitted().map((event) => [event.eventId, event.payload.withdrawnReason, event.payload.decidedBy])).toEqual([
      ['customer_groups.approval.withdrawn', 'requester', { actorType: 'customer_user', actorId: REQUESTER_ID }],
    ])
  })

  it('answers approval_withdraw_forbidden to a same-company user who is not the requester', async () => {
    const { service } = setup()
    const { approval } = await service.requestApproval(requestInput())
    await expectServiceError(
      service.withdrawApproval({ scope: SCOPE, approvalId: approval.id, actor: BUYER_APPROVER }),
      'approval_withdraw_forbidden',
    )
  })

  it('answers approval_not_found to a user of another company', async () => {
    const { service } = setup()
    const { approval } = await service.requestApproval(requestInput())
    await expectServiceError(
      service.withdrawApproval({
        scope: SCOPE,
        approvalId: approval.id,
        actor: { actorType: 'customer_user', actorId: OTHER_COMPANY_USER_ID, customerEntityId: COMPANY_ID },
      }),
      'approval_not_found',
    )
  })

  it.each(['cart_merged', 'cart_expired', 'cart_purged', 'cart_converted_as_quote'] as const)(
    'withdraws as system with reason %s',
    async (reason) => {
      const { service } = setup()
      const { approval } = await service.requestApproval(requestInput())
      mockEmitCustomerGroupsEvent.mockClear()

      const withdrawn = await service.withdrawApproval({ scope: SCOPE, approvalId: approval.id, actor: { actorType: 'system', reason } })

      expect(withdrawn.withdrawnReason).toBe(reason)
      expect(emitted()[0].payload).toMatchObject({ withdrawnReason: reason, decidedBy: { actorType: 'system', actorId: null } })
    },
  )

  it('refuses withdrawing an expired request', async () => {
    const { em, service } = setup()
    const { approval } = await service.requestApproval(requestInput())
    em.databaseNow = new Date(em.databaseNow.getTime() + 15 * DAY_MS)
    const error = await expectServiceError(
      service.withdrawApproval({ scope: SCOPE, approvalId: approval.id, actor: REQUESTER }),
      'approval_not_pending',
    )
    expect(error.details?.status).toBe('expired')
    const withdraw = em.executed.find(({ sql }) => sql.includes("set status = 'withdrawn'"))
    expect(withdraw?.sql).toContain('expires_at > now()')
  })
})

import {
  BUYER_APPROVER_ID,
  CART_ID,
  COMPANY_ID,
  DAY_MS,
  FakeApprovalEntityManager,
  OTHER_COMPANY_ID,
  OTHER_COMPANY_USER_ID,
  OTHER_ORG_ID,
  REQUESTER_ID,
  TENANT_ID,
} from '../../services/__tests__/approvalServiceTestKit'

const mockEmitCustomerGroupsEvent = jest.fn(async (..._args: unknown[]) => {})
const mockReportError = jest.fn()

jest.mock('../../events', () => ({
  emitCustomerGroupsEvent: (...args: unknown[]) => mockEmitCustomerGroupsEvent(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (
    em: { find: (...args: unknown[]) => unknown },
    entity: unknown,
    where: unknown,
    options: unknown,
  ) => em.find(entity, where, options),
  findOneWithDecryption: (
    em: { findOne: (...args: unknown[]) => unknown },
    entity: unknown,
    where: unknown,
    options: unknown,
  ) => em.findOne(entity, where, options),
}))

import { NO_PORTAL_RECIPIENT_ID } from '../approvalPortalAudience'
import { EXPIRE_APPROVALS_BATCH_SIZE, expirePendingApprovals } from '../expireApprovals'

const OTHER_TENANT_ID = '11111111-1111-4111-8111-999999999999'

function emittedIds(): string[] {
  return mockEmitCustomerGroupsEvent.mock.calls.map(([eventId, payload]) => `${eventId as string}:${(payload as { approvalId: string }).approvalId}`)
}

beforeEach(() => {
  mockEmitCustomerGroupsEvent.mockClear()
  mockReportError.mockClear()
})

describe('expirePendingApprovals', () => {
  it('expires only pending rows past expires_at on the database clock and emits once per row', async () => {
    const em = new FakeApprovalEntityManager()
    const due = em.seedApproval({ expiresAt: new Date(em.databaseNow.getTime() - 1) })
    const dueOtherOrg = em.seedApproval({
      organizationId: OTHER_ORG_ID,
      subjectId: '77777777-7777-4777-8777-000000000001',
      expiresAt: new Date(em.databaseNow.getTime() - DAY_MS),
    })
    const live = em.seedApproval({ subjectId: '77777777-7777-4777-8777-000000000002' })
    const decided = em.seedApproval({
      subjectId: '77777777-7777-4777-8777-000000000003',
      status: 'approved',
      expiresAt: new Date(em.databaseNow.getTime() - DAY_MS),
    })
    const otherTenant = em.seedApproval({
      tenantId: OTHER_TENANT_ID,
      subjectId: '77777777-7777-4777-8777-000000000004',
      expiresAt: new Date(em.databaseNow.getTime() - DAY_MS),
    })

    const result = await expirePendingApprovals({ em: em.asEntityManager(), rbac: null, tenantId: TENANT_ID })

    expect(result).toEqual({ expiredCount: 2, emitFailures: 0 })
    const statusOf = (id: string) => em.rows.find((row) => row.id === id)?.status
    expect(statusOf(due.id)).toBe('expired')
    expect(statusOf(dueOtherOrg.id)).toBe('expired')
    expect(statusOf(live.id)).toBe('pending')
    expect(statusOf(decided.id)).toBe('approved')
    expect(statusOf(otherTenant.id)).toBe('pending')
    expect(emittedIds().sort()).toEqual(
      [`customer_groups.approval.expired:${due.id}`, `customer_groups.approval.expired:${dueOtherOrg.id}`].sort(),
    )
    const [, payload, options] = mockEmitCustomerGroupsEvent.mock.calls[0] as [string, Record<string, unknown>, Record<string, unknown>]
    expect(payload).toMatchObject({ status: 'expired', decidedBy: { actorType: 'system', actorId: null }, subjectId: expect.any(String) })
    expect(options).toMatchObject({ persistent: true, tenantId: TENANT_ID })
  })

  it('is one compare-and-set statement per batch on the database clock with skip locked', async () => {
    const em = new FakeApprovalEntityManager()
    em.seedApproval({ expiresAt: new Date(em.databaseNow.getTime() - 1) })

    await expirePendingApprovals({ em: em.asEntityManager(), rbac: null, tenantId: TENANT_ID })

    const sweep = em.executed.find(({ sql }) => sql.includes("set status = 'expired'"))
    expect(sweep?.sql).toContain("status = 'pending' and expires_at <= now()")
    expect(sweep?.sql).toContain('for update skip locked')
    expect(sweep?.sql).toContain(`limit ${EXPIRE_APPROVALS_BATCH_SIZE}`)
    expect(sweep?.sql).toContain('returning id')
    expect(sweep?.params).toEqual([TENANT_ID, TENANT_ID])
  })

  it('pages through more than one batch', async () => {
    const em = new FakeApprovalEntityManager()
    for (let index = 0; index < EXPIRE_APPROVALS_BATCH_SIZE + 5; index += 1) {
      em.seedApproval({
        subjectId: `77777777-7777-4777-8777-${String(index).padStart(12, '0')}`,
        expiresAt: new Date(em.databaseNow.getTime() - 1),
      })
    }

    const result = await expirePendingApprovals({ em: em.asEntityManager(), rbac: null, tenantId: TENANT_ID })

    expect(result.expiredCount).toBe(EXPIRE_APPROVALS_BATCH_SIZE + 5)
    expect(mockEmitCustomerGroupsEvent).toHaveBeenCalledTimes(EXPIRE_APPROVALS_BATCH_SIZE + 5)
    expect(em.executed.filter(({ sql }) => sql.includes("set status = 'expired'"))).toHaveLength(2)
  })

  it('does not emit again on a re-run', async () => {
    const em = new FakeApprovalEntityManager()
    em.seedApproval({ subjectId: CART_ID, expiresAt: new Date(em.databaseNow.getTime() - 1) })

    await expirePendingApprovals({ em: em.asEntityManager(), rbac: null, tenantId: TENANT_ID })
    mockEmitCustomerGroupsEvent.mockClear()
    const again = await expirePendingApprovals({ em: em.asEntityManager(), rbac: null, tenantId: TENANT_ID })

    expect(again).toEqual({ expiredCount: 0, emitFailures: 0 })
    expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
  })

  it('reports an emit failure and continues with the next row', async () => {
    const em = new FakeApprovalEntityManager()
    em.seedCustomerUser(REQUESTER_ID, '33333333-3333-4333-8333-333333333333')
    const first = em.seedApproval({ id: '00000000-0000-4000-8000-000000000001', expiresAt: new Date(em.databaseNow.getTime() - 1) })
    const second = em.seedApproval({
      id: '00000000-0000-4000-8000-000000000002',
      subjectId: '77777777-7777-4777-8777-000000000009',
      expiresAt: new Date(em.databaseNow.getTime() - 1),
    })
    mockEmitCustomerGroupsEvent.mockRejectedValueOnce(new Error('bus down'))

    const result = await expirePendingApprovals({ em: em.asEntityManager(), rbac: null, tenantId: TENANT_ID })

    expect(result).toEqual({ expiredCount: 2, emitFailures: 1 })
    expect(em.rows.find((row) => row.id === first.id)?.status).toBe('expired')
    expect(emittedIds()).toEqual([`customer_groups.approval.expired:${first.id}`, `customer_groups.approval.expired:${second.id}`])
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ code: 'customer_groups.expire_approvals.emit_failed' }))
  })

  it('resolves the portal decide audience once per company within a tick', async () => {
    const em = new FakeApprovalEntityManager()
    em.seedCustomerUser(REQUESTER_ID, COMPANY_ID)
    em.seedCustomerUser(BUYER_APPROVER_ID, COMPANY_ID)
    em.seedCustomerUser(OTHER_COMPANY_USER_ID, OTHER_COMPANY_ID)
    for (let index = 0; index < 5; index += 1) {
      em.seedApproval({
        subjectId: `77777777-7777-4777-8777-${String(index).padStart(12, '0')}`,
        expiresAt: new Date(em.databaseNow.getTime() - 1),
      })
    }
    em.seedApproval({
      customerId: OTHER_COMPANY_ID,
      requestedByActorType: 'staff_user',
      subjectId: '77777777-7777-4777-8777-100000000000',
      expiresAt: new Date(em.databaseNow.getTime() - 1),
    })
    const userHasAllFeatures = jest.fn(async (userId: string) => userId !== REQUESTER_ID)

    const result = await expirePendingApprovals({ em: em.asEntityManager(), rbac: { userHasAllFeatures }, tenantId: TENANT_ID })

    expect(result).toEqual({ expiredCount: 6, emitFailures: 0 })
    expect(userHasAllFeatures).toHaveBeenCalledTimes(3)
    const audiences = mockEmitCustomerGroupsEvent.mock.calls.map(([, payload]) => (payload as { customerId: string; recipientUserIds: string[] }))
    expect(audiences.filter((payload) => payload.customerId === COMPANY_ID).map((payload) => payload.recipientUserIds)).toEqual(
      Array.from({ length: 5 }, () => [REQUESTER_ID, BUYER_APPROVER_ID]),
    )
    expect(audiences.find((payload) => payload.customerId === OTHER_COMPANY_ID)?.recipientUserIds).toEqual([OTHER_COMPANY_USER_ID])
    expect(audiences.every((payload) => !payload.recipientUserIds.includes(NO_PORTAL_RECIPIENT_ID))).toBe(true)
  })

  it('does not reuse the audience cache across ticks', async () => {
    const em = new FakeApprovalEntityManager()
    em.seedCustomerUser(BUYER_APPROVER_ID, COMPANY_ID)
    em.seedApproval({ subjectId: CART_ID, expiresAt: new Date(em.databaseNow.getTime() - 1) })
    const userHasAllFeatures = jest.fn(async () => true)

    await expirePendingApprovals({ em: em.asEntityManager(), rbac: { userHasAllFeatures }, tenantId: TENANT_ID })
    em.seedApproval({ subjectId: '77777777-7777-4777-8777-200000000000', expiresAt: new Date(em.databaseNow.getTime() - 1) })
    await expirePendingApprovals({ em: em.asEntityManager(), rbac: { userHasAllFeatures }, tenantId: TENANT_ID })

    expect(userHasAllFeatures).toHaveBeenCalledTimes(2)
  })
})

import type { EntityManager } from '@mikro-orm/postgresql'
import { CustomerPurchaseApproval } from '../../data/entities'
import { createPurchaseApprovalPrivacyHandler } from '../approvalPrivacy'

const scope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}
const PORTAL_USER_ID = '55555555-5555-4555-8555-555555555555'
const STAFF_ID = '66666666-6666-4666-8666-666666666666'

function fakeEm(counts: { rows: number; notes: number }) {
  const count = jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
    if ('$or' in where) return counts.rows
    return counts.notes
  })
  const nativeUpdate = jest.fn(async () => counts.notes)
  return { em: { count, nativeUpdate } as unknown as EntityManager, count, nativeUpdate }
}

describe('createPurchaseApprovalPrivacyHandler', () => {
  it('finds a portal user as requester or buyer decider, scoped to tenant and organization', async () => {
    const { em, count } = fakeEm({ rows: 2, notes: 1 })
    const handler = createPurchaseApprovalPrivacyHandler(em)

    await expect(handler.findSubjects!(scope, { identifiers: [{ kind: 'portal_user_id', value: PORTAL_USER_ID }] }))
      .resolves.toEqual([{ kind: 'customer_accounts:user', id: PORTAL_USER_ID }])
    expect(count).toHaveBeenCalledWith(CustomerPurchaseApproval, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      $or: [
        { requestedByActorType: 'customer_user', requestedByActorId: PORTAL_USER_ID },
        { buyerDecidedByActorType: 'customer_user', buyerDecidedByActorId: PORTAL_USER_ID },
      ],
    })
  })

  it('keeps the rows and erases the buyer decision notes of a portal user', async () => {
    const { em, nativeUpdate } = fakeEm({ rows: 2, notes: 1 })
    const handler = createPurchaseApprovalPrivacyHandler(em)
    const request = { scope, subject: { kind: 'customer_accounts:user', id: PORTAL_USER_ID }, lookup: {} }

    const dry = await handler.eraseSubject!(request, { dryRun: true, mode: 'anonymize' })
    expect(dry).toMatchObject({ deleted: 0, anonymized: 1, blockers: [] })
    expect(dry.retained).toEqual([expect.objectContaining({ table: 'customer_purchase_approvals', count: 2 })])
    expect(nativeUpdate).not.toHaveBeenCalled()

    const erased = await handler.eraseSubject!(request, { dryRun: false, mode: 'anonymize' })
    expect(erased.anonymized).toBe(1)
    expect(erased.tableBreakdown).toContainEqual({ table: 'customer_purchase_approvals', count: 1, action: 'anonymize' })
    expect(nativeUpdate).toHaveBeenCalledWith(
      CustomerPurchaseApproval,
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        buyerDecidedByActorType: 'customer_user',
        buyerDecidedByActorId: PORTAL_USER_ID,
        buyerDecisionNote: { $ne: null },
      },
      { buyerDecisionNote: null },
    )
  })

  it('erases the merchant decision notes of a staff user', async () => {
    const { em, nativeUpdate } = fakeEm({ rows: 1, notes: 3 })
    const handler = createPurchaseApprovalPrivacyHandler(em)
    const request = { scope, subject: { kind: 'auth:user', id: STAFF_ID }, lookup: {} }

    const erased = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete', fallbackToAnonymize: true })

    expect(erased).toMatchObject({ deleted: 0, anonymized: 3, blockers: [] })
    expect(nativeUpdate).toHaveBeenCalledWith(
      CustomerPurchaseApproval,
      expect.objectContaining({ merchantDecidedByActorType: 'staff_user', merchantDecidedByActorId: STAFF_ID }),
      { merchantDecisionNote: null },
    )
  })

  it('blocks a strict hard delete without touching the notes', async () => {
    const { em, nativeUpdate } = fakeEm({ rows: 1, notes: 1 })
    const handler = createPurchaseApprovalPrivacyHandler(em)
    const request = { scope, subject: { kind: 'auth:user', id: STAFF_ID }, lookup: {} }

    const result = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete' })

    expect(result.blockers).toEqual([expect.objectContaining({ reason: 'referential_integrity', canFallbackAnonymize: true })])
    expect(result.anonymized).toBe(0)
    expect(nativeUpdate).not.toHaveBeenCalled()
  })

  it('runs the write inside the execution receipt when one is given', async () => {
    const { em, nativeUpdate } = fakeEm({ rows: 1, notes: 1 })
    const handler = createPurchaseApprovalPrivacyHandler(em)
    const request = { scope, subject: { kind: 'customer_accounts:user', id: PORTAL_USER_ID }, lookup: {} }
    const withReceipt = jest.fn(async (_operation: string, execute: (tx?: EntityManager) => Promise<unknown>) => execute(em))

    await handler.eraseSubject!(request, { dryRun: false, mode: 'anonymize', execution: { withReceipt } as never })

    expect(withReceipt).toHaveBeenCalledWith('erase', expect.any(Function))
    expect(nativeUpdate).toHaveBeenCalledTimes(1)
  })

  it('reports nothing for a subject without approvals', async () => {
    const { em } = fakeEm({ rows: 0, notes: 0 })
    const handler = createPurchaseApprovalPrivacyHandler(em)
    await expect(handler.countSubject!({ scope, subject: { kind: 'auth:user', id: STAFF_ID }, lookup: {} }))
      .resolves.toEqual({ sections: [], files: 0 })
  })
})

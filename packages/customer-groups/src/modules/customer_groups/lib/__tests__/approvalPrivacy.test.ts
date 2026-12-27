import type { EntityManager } from '@mikro-orm/postgresql'
import { CustomerPurchaseApproval, CustomerPurchaseApprovalEmailDelivery } from '../../data/entities'
import { createPurchaseApprovalPrivacyHandler } from '../approvalPrivacy'

const scope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}
const PORTAL_USER_ID = '55555555-5555-4555-8555-555555555555'
const STAFF_ID = '66666666-6666-4666-8666-666666666666'

function fakeEm(counts: { rows: number; notes: number; deliveries?: number }) {
  const count = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
    if (entity === CustomerPurchaseApprovalEmailDelivery) return counts.deliveries ?? 0
    if ('$or' in where) return counts.rows
    return counts.notes
  })
  const nativeUpdate = jest.fn(async () => counts.notes)
  const nativeDelete = jest.fn(async () => counts.deliveries ?? 0)
  return { em: { count, nativeUpdate, nativeDelete } as unknown as EntityManager, count, nativeUpdate, nativeDelete }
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

  it('counts and deletes the e-mail delivery rows of an erased portal user, scoped to tenant and organization', async () => {
    const { em, count, nativeDelete } = fakeEm({ rows: 1, notes: 0, deliveries: 2 })
    const handler = createPurchaseApprovalPrivacyHandler(em)
    const request = { scope, subject: { kind: 'customer_accounts:user', id: PORTAL_USER_ID }, lookup: {} }
    const ledgerWhere = { tenantId: scope.tenantId, organizationId: scope.organizationId, recipientKey: PORTAL_USER_ID }

    await expect(handler.countSubject!(request)).resolves.toEqual({
      sections: [
        { key: 'customer_purchase_approvals', records: 1 },
        { key: 'customer_purchase_approval_email_deliveries', records: 2 },
      ],
      files: 0,
    })
    expect(count).toHaveBeenCalledWith(CustomerPurchaseApprovalEmailDelivery, ledgerWhere)

    const dry = await handler.eraseSubject!(request, { dryRun: true, mode: 'anonymize' })
    expect(dry).toMatchObject({ deleted: 2, blockers: [] })
    expect(nativeDelete).not.toHaveBeenCalled()

    const erased = await handler.eraseSubject!(request, { dryRun: false, mode: 'anonymize' })
    expect(erased.deleted).toBe(2)
    expect(erased.tableBreakdown).toContainEqual({ table: 'customer_purchase_approval_email_deliveries', count: 2, action: 'delete' })
    expect(nativeDelete).toHaveBeenCalledWith(CustomerPurchaseApprovalEmailDelivery, ledgerWhere)
  })

  it('finds and erases a portal user who only received approval e-mails', async () => {
    const { em, nativeDelete } = fakeEm({ rows: 0, notes: 0, deliveries: 1 })
    const handler = createPurchaseApprovalPrivacyHandler(em)
    const tenantScope = { tenantId: scope.tenantId }

    await expect(handler.findSubjects!(tenantScope, { identifiers: [{ kind: 'portal_user_id', value: PORTAL_USER_ID }] }))
      .resolves.toEqual([{ kind: 'customer_accounts:user', id: PORTAL_USER_ID }])

    const erased = await handler.eraseSubject!(
      { scope: tenantScope, subject: { kind: 'customer_accounts:user', id: PORTAL_USER_ID }, lookup: {} },
      { dryRun: false, mode: 'hard_delete' },
    )
    expect(erased).toMatchObject({ deleted: 1, blockers: [] })
    expect(nativeDelete).toHaveBeenCalledWith(CustomerPurchaseApprovalEmailDelivery, {
      tenantId: scope.tenantId,
      recipientKey: PORTAL_USER_ID,
    })
  })

  it('never touches the delivery ledger for a staff user or while a strict hard delete is blocked', async () => {
    const { em, count, nativeDelete } = fakeEm({ rows: 1, notes: 0, deliveries: 4 })
    const handler = createPurchaseApprovalPrivacyHandler(em)

    await handler.eraseSubject!({ scope, subject: { kind: 'auth:user', id: STAFF_ID }, lookup: {} }, { dryRun: false, mode: 'anonymize' })
    expect(count).not.toHaveBeenCalledWith(CustomerPurchaseApprovalEmailDelivery, expect.anything())

    const blocked = await handler.eraseSubject!(
      { scope, subject: { kind: 'customer_accounts:user', id: PORTAL_USER_ID }, lookup: {} },
      { dryRun: false, mode: 'hard_delete' },
    )
    expect(blocked.blockers?.length).toBe(1)
    expect(nativeDelete).not.toHaveBeenCalled()
  })
})

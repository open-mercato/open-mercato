import { approvalNotFoundError, mapApprovalServiceError } from '../approvalErrors'
import { CustomerPurchaseApprovalServiceError } from '../../services/customerPurchaseApprovalService'

const translate = (key: string) => `t:${key}`
const STAFF_ID = '11111111-1111-4111-8111-111111111111'

function duckTyped(code: string, details?: unknown) {
  return { name: 'CustomerPurchaseApprovalServiceError', code, message: '[internal] x', details }
}

describe('mapApprovalServiceError', () => {
  it('maps approval_not_found to the unknown-id 404 body', () => {
    const mapped = mapApprovalServiceError(duckTyped('approval_not_found'), translate)
    expect(mapped?.status).toBe(404)
    expect(mapped?.body).toEqual(approvalNotFoundError(translate).body)
    expect(mapped?.body).toEqual({ error: 't:customer_groups.errors.approval_not_found', code: 'approval_not_found' })
  })

  it('maps approval_not_pending to 409 naming both slots and their deciders', () => {
    const details = {
      status: 'approved',
      buyerDecision: 'not_required',
      merchantDecision: 'approved',
      buyer: { decision: 'not_required', decidedBy: null, decidedAt: null },
      merchant: {
        decision: 'approved',
        decidedBy: { actorType: 'staff_user', actorId: STAFF_ID },
        decidedAt: '2026-12-17T10:00:00.000Z',
      },
    } as const
    const error = new CustomerPurchaseApprovalServiceError('approval_not_pending', '[internal] not pending', details)
    const mapped = mapApprovalServiceError(error, translate)
    expect(mapped?.status).toBe(409)
    expect(mapped?.body).toEqual({
      error: 't:customer_groups.errors.approval_not_pending',
      code: 'approval_not_pending',
      ...details,
    })
  })

  it.each([
    ['approval_self_decision_forbidden', 403],
    ['approval_withdraw_forbidden', 403],
  ])('maps %s to %i with its code-keyed message', (code, status) => {
    const mapped = mapApprovalServiceError(duckTyped(code), translate)
    expect(mapped?.status).toBe(status)
    expect(mapped?.body).toEqual({ error: `t:customer_groups.errors.${code}`, code })
  })

  it('recognises the error by shape, not by class identity', () => {
    expect(mapApprovalServiceError(duckTyped('approval_withdraw_forbidden'), translate)).not.toBeNull()
  })

  it('leaves create-only codes and unrelated errors to the route', () => {
    expect(mapApprovalServiceError(duckTyped('invalid_buyer'), translate)).toBeNull()
    expect(mapApprovalServiceError(duckTyped('invalid_expires_at'), translate)).toBeNull()
    expect(mapApprovalServiceError(new Error('boom'), translate)).toBeNull()
    expect(mapApprovalServiceError({ name: 'Other', code: 'approval_not_found' }, translate)).toBeNull()
  })
})

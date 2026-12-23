import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { customerPurchaseApprovalWithdrawnReasonSchema, customerPurchaseApprovalWithdrawnReasonValues } from '../data/validators'
import { approvalViewResponseSchema } from '../lib/approvalResponses'

const LIST_AND_DETAIL_ROUTES = [
  'api/portal/approvals/route.ts',
  'api/portal/approvals/[id]/route.ts',
  'api/customer-groups/approvals/route.ts',
  'api/customer-groups/approvals/[id]/route.ts',
]

describe('purchase approval withdrawnReason contract', () => {
  it('accepts every reason the service and entity can store, including cart_converted_as_quote', () => {
    for (const reason of ['requester', 'cart_merged', 'cart_expired', 'cart_purged', 'cart_converted_as_quote']) {
      expect(customerPurchaseApprovalWithdrawnReasonSchema.safeParse(reason).success).toBe(true)
    }
    expect(customerPurchaseApprovalWithdrawnReasonSchema.safeParse('unknown').success).toBe(false)
  })

  it('derives the response withdrawnReason from the shared schema', () => {
    const source = readFileSync(join(__dirname, '..', 'lib/approvalResponses.ts'), 'utf8')
    expect(source).toContain('withdrawnReason: customerPurchaseApprovalWithdrawnReasonSchema.nullable()')
    expect(source).not.toContain("z.enum(['requester'")
    const shape = approvalViewResponseSchema.shape.withdrawnReason
    for (const reason of customerPurchaseApprovalWithdrawnReasonValues) expect(shape.safeParse(reason).success).toBe(true)
    expect(shape.safeParse(null).success).toBe(true)
  })

  it.each(LIST_AND_DETAIL_ROUTES)('%s documents its response with the shared approval view schema', (route) => {
    const source = readFileSync(join(__dirname, '..', route), 'utf8')
    expect(source).toMatch(/approval(List|Item)ResponseSchema/)
    expect(source).not.toContain('withdrawnReason: z.')
  })
})

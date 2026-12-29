import {
  customerPurchaseApprovalDecideRequestSchema,
  customerPurchaseApprovalListQuerySchema,
  customerPurchaseApprovalPortalListQuerySchema,
} from '../validators'

const UUID_A = '11111111-1111-4111-8111-111111111111'
const UUID_B = '22222222-2222-4222-8222-222222222222'

describe('customerPurchaseApprovalDecideRequestSchema', () => {
  it('accepts a bare decision with no note', () => {
    expect(customerPurchaseApprovalDecideRequestSchema.safeParse({ decision: 'approved' }).success).toBe(true)
    expect(customerPurchaseApprovalDecideRequestSchema.safeParse({ decision: 'rejected' }).success).toBe(true)
  })

  it('accepts a decision with a note and trims it', () => {
    const result = customerPurchaseApprovalDecideRequestSchema.safeParse({ decision: 'rejected', note: '  Exceeds normal pattern ' })
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.note).toBe('Exceeds normal pattern')
  })

  it('rejects a decision outside approved | rejected', () => {
    expect(customerPurchaseApprovalDecideRequestSchema.safeParse({ decision: 'pending' }).success).toBe(false)
    expect(customerPurchaseApprovalDecideRequestSchema.safeParse({}).success).toBe(false)
  })

  it('rejects an empty or blank note and a note over 2000 characters', () => {
    expect(customerPurchaseApprovalDecideRequestSchema.safeParse({ decision: 'approved', note: '' }).success).toBe(false)
    expect(customerPurchaseApprovalDecideRequestSchema.safeParse({ decision: 'approved', note: '   ' }).success).toBe(false)
    expect(customerPurchaseApprovalDecideRequestSchema.safeParse({ decision: 'approved', note: 'x'.repeat(2001) }).success).toBe(false)
    expect(customerPurchaseApprovalDecideRequestSchema.safeParse({ decision: 'approved', note: 'x'.repeat(2000) }).success).toBe(true)
  })

  it('is strict: actor and scope fields cannot travel in the body', () => {
    for (const extra of ['actorId', 'organizationId', 'tenantId', 'customerEntityId']) {
      expect(customerPurchaseApprovalDecideRequestSchema.safeParse({ decision: 'approved', [extra]: UUID_A }).success).toBe(false)
    }
  })
})

describe('customerPurchaseApprovalListQuerySchema', () => {
  it('defaults page and pageSize and accepts every filter', () => {
    const result = customerPurchaseApprovalListQuerySchema.safeParse({
      status: 'pending',
      customerId: UUID_A,
      subjectType: 'cart',
      ids: `${UUID_A}, ${UUID_B}`,
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.page).toBe(1)
      expect(result.data.pageSize).toBe(20)
    }
  })

  it('caps pageSize at 100', () => {
    expect(customerPurchaseApprovalListQuerySchema.safeParse({ pageSize: '101' }).success).toBe(false)
    expect(customerPurchaseApprovalListQuerySchema.safeParse({ pageSize: '100' }).success).toBe(true)
    expect(customerPurchaseApprovalListQuerySchema.safeParse({ pageSize: '0' }).success).toBe(false)
  })

  it('rejects a status outside the lifecycle enum and a non-uuid customerId', () => {
    expect(customerPurchaseApprovalListQuerySchema.safeParse({ status: 'cancelled' }).success).toBe(false)
    expect(customerPurchaseApprovalListQuerySchema.safeParse({ customerId: 'abc' }).success).toBe(false)
  })

  it('rejects a malformed ids list and more than 100 ids', () => {
    expect(customerPurchaseApprovalListQuerySchema.safeParse({ ids: 'a,b,c' }).success).toBe(false)
    expect(customerPurchaseApprovalListQuerySchema.safeParse({ ids: `${UUID_A},not-a-uuid` }).success).toBe(false)
    const tooMany = Array.from({ length: 101 }, () => UUID_A).join(',')
    expect(customerPurchaseApprovalListQuerySchema.safeParse({ ids: tooMany }).success).toBe(false)
  })
})

describe('customerPurchaseApprovalPortalListQuerySchema', () => {
  it('has no filters beyond pagination', () => {
    const result = customerPurchaseApprovalPortalListQuerySchema.safeParse({})
    expect(result.success).toBe(true)
    if (result.success) expect(result.data).toEqual({ page: 1, pageSize: 20 })
  })

  it('caps pageSize at 100', () => {
    expect(customerPurchaseApprovalPortalListQuerySchema.safeParse({ pageSize: '101' }).success).toBe(false)
    expect(customerPurchaseApprovalPortalListQuerySchema.safeParse({ pageSize: '100' }).success).toBe(true)
  })
})

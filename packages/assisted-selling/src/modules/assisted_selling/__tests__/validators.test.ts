import {
  assistedSellingReleaseModeSchema,
  assistedSellingThreadListQuerySchema,
  assistedSellingThreadOpenRequestSchema,
  assistedSellingStoreSettingsSaveSchema,
  assistedSellingStoreSettingsUpdateSchema,
} from '../data/validators'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const STORE_ID = '33333333-3333-4333-8333-333333333333'

describe('assisted_selling release-mode validator (S10, D-R5-15)', () => {
  test('accepts rep and off', () => {
    expect(assistedSellingReleaseModeSchema.safeParse('rep').success).toBe(true)
    expect(assistedSellingReleaseModeSchema.safeParse('off').success).toBe(true)
  })

  test('refuses ai and both — reserved for Phase 3', () => {
    expect(assistedSellingReleaseModeSchema.safeParse('ai').success).toBe(false)
    expect(assistedSellingReleaseModeSchema.safeParse('both').success).toBe(false)
  })
})

describe('assisted_selling store settings update schema (§5.6)', () => {
  test('accepts the five Release 5 fields at their bounds', () => {
    const lower = assistedSellingStoreSettingsUpdateSchema.safeParse({
      mode: 'rep',
      proposalTtlSeconds: 3600,
      maxProposalLines: 1,
      conversationRetentionDays: 1,
      idleCloseDays: 1,
    })
    const upper = assistedSellingStoreSettingsUpdateSchema.safeParse({
      mode: 'off',
      proposalTtlSeconds: 1209600,
      maxProposalLines: 100,
      conversationRetentionDays: 3650,
      idleCloseDays: 365,
    })
    expect(lower.success).toBe(true)
    expect(upper.success).toBe(true)
  })

  test('accepts an empty JSON object', () => {
    expect(assistedSellingStoreSettingsUpdateSchema.safeParse({}).success).toBe(true)
  })

  test('rejects mode ai and both', () => {
    expect(assistedSellingStoreSettingsUpdateSchema.safeParse({ mode: 'ai' }).success).toBe(false)
    expect(assistedSellingStoreSettingsUpdateSchema.safeParse({ mode: 'both' }).success).toBe(false)
  })

  test.each([
    'aiProposalsRequireRepApproval',
    'aiMaxProposalsPerThreadPerHour',
    'aiMaxTurnsPerThreadPerHour',
    'aiAgentUserId',
  ])('is strict: %s is refused, not dropped', (field) => {
    expect(assistedSellingStoreSettingsUpdateSchema.safeParse({ mode: 'rep', [field]: true }).success).toBe(false)
  })

  test.each([
    ['proposalTtlSeconds', 3599],
    ['proposalTtlSeconds', 1209601],
    ['maxProposalLines', 0],
    ['maxProposalLines', 101],
    ['conversationRetentionDays', 0],
    ['conversationRetentionDays', 3651],
    ['idleCloseDays', 0],
    ['idleCloseDays', 366],
  ])('rejects %s = %d outside its §5.6 bounds', (field, value) => {
    expect(assistedSellingStoreSettingsUpdateSchema.safeParse({ [field]: value }).success).toBe(false)
  })

  test('rejects a non-integer value', () => {
    expect(assistedSellingStoreSettingsUpdateSchema.safeParse({ maxProposalLines: 10.5 }).success).toBe(false)
  })

  test.each([
    ['proposalTtlSeconds', 3600],
    ['maxProposalLines', 1],
    ['conversationRetentionDays', 1],
    ['idleCloseDays', 1],
  ])('requires a JSON number for %s', (field, value) => {
    for (const invalid of [true, [value], String(value), null]) {
      expect(assistedSellingStoreSettingsUpdateSchema.safeParse({ [field]: invalid }).success).toBe(false)
    }
  })
})

describe('assisted_selling store settings save schema (scoping)', () => {
  test('requires tenantId, organizationId and storeId', () => {
    expect(assistedSellingStoreSettingsSaveSchema.safeParse({ mode: 'rep' }).success).toBe(false)
    expect(
      assistedSellingStoreSettingsSaveSchema.safeParse({
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        storeId: STORE_ID,
        mode: 'rep',
      }).success,
    ).toBe(true)
  })

  test('still refuses mode both once scoped', () => {
    const parsed = assistedSellingStoreSettingsSaveSchema.safeParse({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      storeId: STORE_ID,
      mode: 'both',
    })
    expect(parsed.success).toBe(false)
  })
})

describe('assistedSellingThreadOpenRequestSchema', () => {
  const cartId = '44444444-4444-4444-8444-444444444444'

  it('accepts a cart id with or without a message and trims the message', () => {
    expect(assistedSellingThreadOpenRequestSchema.parse({ cartId })).toEqual({ cartId })
    expect(assistedSellingThreadOpenRequestSchema.parse({ cartId, message: '  Hello  ' })).toEqual({ cartId, message: 'Hello' })
    expect(assistedSellingThreadOpenRequestSchema.parse({ cartId, message: '   ' })).toEqual({ cartId, message: '' })
  })

  it('caps the trimmed message at 2000 characters', () => {
    expect(assistedSellingThreadOpenRequestSchema.safeParse({ cartId, message: `  ${'a'.repeat(2000)}  ` }).success).toBe(true)
    expect(assistedSellingThreadOpenRequestSchema.safeParse({ cartId, message: 'a'.repeat(2001) }).success).toBe(false)
  })

  it('refuses a non-uuid cart id, a missing cart id and unknown keys', () => {
    expect(assistedSellingThreadOpenRequestSchema.safeParse({ cartId: 'cart-1' }).success).toBe(false)
    expect(assistedSellingThreadOpenRequestSchema.safeParse({}).success).toBe(false)
    expect(assistedSellingThreadOpenRequestSchema.safeParse({ cartId, organizationId: cartId }).success).toBe(false)
  })
})

describe('assistedSellingThreadListQuerySchema', () => {
  const uuid = '55555555-5555-4555-8555-555555555555'

  it('coerces paging and accepts every filter', () => {
    expect(
      assistedSellingThreadListQuerySchema.parse({ page: '2', pageSize: '100', storeId: uuid, status: 'closed', assignedActorId: uuid, hasLiveProposals: 'false' }),
    ).toEqual({ page: 2, pageSize: 100, storeId: uuid, status: 'closed', assignedActorId: uuid, hasLiveProposals: 'false' })
    expect(assistedSellingThreadListQuerySchema.parse({ assignedActorId: 'me' }).assignedActorId).toBe('me')
    expect(assistedSellingThreadListQuerySchema.parse({ assignedActorId: 'unassigned' }).assignedActorId).toBe('unassigned')
  })

  it('refuses pageSize above 100, an unknown status and a malformed assignee', () => {
    expect(assistedSellingThreadListQuerySchema.safeParse({ pageSize: '101' }).success).toBe(false)
    expect(assistedSellingThreadListQuerySchema.safeParse({ pageSize: '0' }).success).toBe(false)
    expect(assistedSellingThreadListQuerySchema.safeParse({ status: 'archived' }).success).toBe(false)
    expect(assistedSellingThreadListQuerySchema.safeParse({ assignedActorId: 'someone' }).success).toBe(false)
    expect(assistedSellingThreadListQuerySchema.safeParse({ storeId: 'store-1' }).success).toBe(false)
  })
})

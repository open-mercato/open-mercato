import {
  ASSISTED_SELLING_IDEMPOTENCY_KEY_MAX_LENGTH,
  ASSISTED_SELLING_IDEMPOTENCY_KEY_MIN_LENGTH,
  ASSISTED_SELLING_PROPOSAL_MAX_LINES,
  assistedSellingProposalAuthorLineSchema,
  assistedSellingProposalAuthorRequestSchema,
  assistedSellingProposalReauthorRequestSchema,
  assistedSellingProposalWithdrawRequestSchema,
  ASSISTED_SELLING_BUYER_THREAD_MESSAGE_LIMIT,
  ASSISTED_SELLING_MESSAGE_MAX_LENGTH,
  assistedSellingBuyerMessagePostRequestSchema,
  assistedSellingBuyerThreadOpenRequestSchema,
  assistedSellingMessagePostRequestSchema,
  assistedSellingReleaseModeSchema,
  assistedSellingThreadAssignRequestSchema,
  assistedSellingThreadJoinRequestSchema,
  assistedSellingThreadLeaveRequestSchema,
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

describe('assisted_selling staff thread action schemas (§6.1)', () => {
  test('join and leave accept only an empty body', () => {
    for (const schema of [assistedSellingThreadJoinRequestSchema, assistedSellingThreadLeaveRequestSchema]) {
      expect(schema.safeParse({}).success).toBe(true)
      expect(schema.safeParse({ actorId: TENANT_ID }).success).toBe(false)
    }
  })

  test('assign takes an optional uuid actorId and an optional version, nothing else', () => {
    expect(assistedSellingThreadAssignRequestSchema.safeParse({}).success).toBe(true)
    expect(assistedSellingThreadAssignRequestSchema.parse({ actorId: ORG_ID, updatedAt: '2026-12-22T10:00:00.000Z' })).toEqual({
      actorId: ORG_ID,
      updatedAt: '2026-12-22T10:00:00.000Z',
    })
    expect(assistedSellingThreadAssignRequestSchema.safeParse({ actorId: 'someone' }).success).toBe(false)
    expect(assistedSellingThreadAssignRequestSchema.safeParse({ updatedAt: '   ' }).success).toBe(false)
    expect(assistedSellingThreadAssignRequestSchema.safeParse({ tenantId: TENANT_ID }).success).toBe(false)
  })
})

describe('assisted_selling staff message schema (§6.1, S24)', () => {
  test('trims the body and accepts text up to the shared limit', () => {
    expect(ASSISTED_SELLING_MESSAGE_MAX_LENGTH).toBe(2000)
    expect(assistedSellingMessagePostRequestSchema.parse({ body: '  Hello  ' })).toEqual({ body: 'Hello' })
    expect(assistedSellingMessagePostRequestSchema.safeParse({ body: 'x'.repeat(2000), bodyFormat: 'text' }).success).toBe(true)
  })

  test('refuses an empty body, markdown and unknown fields', () => {
    expect(assistedSellingMessagePostRequestSchema.safeParse({ body: '   ' }).success).toBe(false)
    expect(assistedSellingMessagePostRequestSchema.safeParse({ body: 'Hi', bodyFormat: 'markdown' }).success).toBe(false)
    expect(assistedSellingMessagePostRequestSchema.safeParse({ body: 'Hi', participantId: ORG_ID }).success).toBe(false)
  })

  test('a 2001-character body fails with a too_big issue naming the limit', () => {
    const result = assistedSellingMessagePostRequestSchema.safeParse({ body: 'x'.repeat(2001) })
    expect(result.success).toBe(false)
    expect(result.error?.issues[0]).toMatchObject({ code: 'too_big', maximum: 2000, path: ['body'] })
  })
})

describe('assisted_selling buyer request schemas (§6.2)', () => {
  test('the buyer open body is a strict empty object', () => {
    expect(assistedSellingBuyerThreadOpenRequestSchema.safeParse({}).success).toBe(true)
    expect(assistedSellingBuyerThreadOpenRequestSchema.safeParse({ cartId: STORE_ID }).success).toBe(false)
  })

  test('the buyer message body reuses the staff message definition and its one limit', () => {
    expect(assistedSellingBuyerMessagePostRequestSchema).toBe(assistedSellingMessagePostRequestSchema)
    expect(assistedSellingBuyerMessagePostRequestSchema.parse({ body: '  Hello  ' })).toEqual({ body: 'Hello' })
    expect(assistedSellingBuyerMessagePostRequestSchema.safeParse({ body: 'x'.repeat(ASSISTED_SELLING_MESSAGE_MAX_LENGTH) }).success).toBe(true)
    expect(assistedSellingBuyerMessagePostRequestSchema.safeParse({ body: 'x'.repeat(ASSISTED_SELLING_MESSAGE_MAX_LENGTH + 1) }).success).toBe(false)
    expect(assistedSellingBuyerMessagePostRequestSchema.safeParse({ body: 'Hi', bodyFormat: 'markdown' }).success).toBe(false)
    expect(assistedSellingBuyerMessagePostRequestSchema.safeParse({ body: '   ' }).success).toBe(false)
    expect(assistedSellingBuyerMessagePostRequestSchema.safeParse({ body: 'Hi', extra: true }).success).toBe(false)
  })

  test('the buyer thread read returns at most 100 messages', () => {
    expect(ASSISTED_SELLING_BUYER_THREAD_MESSAGE_LIMIT).toBe(100)
  })
})

describe('proposal authoring validators (spec §6.3, §10.2)', () => {
  const PRODUCT_ID = '55555555-5555-4555-8555-555555555555'
  const VARIANT_ID = '66666666-6666-4666-8666-666666666666'
  const line = { productId: PRODUCT_ID, quantity: '2' }
  const body = { lines: [line], idempotencyKey: 'key-12345678' }

  test('accepts a line with an optional variant, a decimal quantity and a configuration', () => {
    expect(assistedSellingProposalAuthorLineSchema.parse({ ...line, variantId: VARIANT_ID, quantity: '1.5', configuration: { size: 'L' } })).toEqual({
      productId: PRODUCT_ID,
      variantId: VARIANT_ID,
      quantity: '1.5',
      configuration: { size: 'L' },
    })
    expect(assistedSellingProposalAuthorLineSchema.parse({ ...line, configuration: null }).configuration).toBeNull()
  })

  test("turns an empty variantId into null (#8418 server half)", () => {
    expect(assistedSellingProposalAuthorLineSchema.parse({ ...line, variantId: '' }).variantId).toBeNull()
  })

  test.each(['0', '0.0', '-1', '1e3', '', ' 1', 'abc'])('refuses quantity %p', (quantity) => {
    expect(assistedSellingProposalAuthorLineSchema.safeParse({ ...line, quantity }).success).toBe(false)
  })

  test('refuses a number quantity and unknown line keys', () => {
    expect(assistedSellingProposalAuthorLineSchema.safeParse({ ...line, quantity: 2 }).success).toBe(false)
    expect(assistedSellingProposalAuthorLineSchema.safeParse({ ...line, unitPrice: '1' }).success).toBe(false)
  })

  test('requires 1 to 100 lines', () => {
    expect(ASSISTED_SELLING_PROPOSAL_MAX_LINES).toBe(100)
    expect(assistedSellingProposalAuthorRequestSchema.safeParse({ ...body, lines: [] }).success).toBe(false)
    expect(assistedSellingProposalAuthorRequestSchema.safeParse({ ...body, lines: Array.from({ length: 100 }, () => line) }).success).toBe(true)
    expect(assistedSellingProposalAuthorRequestSchema.safeParse({ ...body, lines: Array.from({ length: 101 }, () => line) }).success).toBe(false)
  })

  test('bounds the idempotency key to 8…128 characters', () => {
    expect(ASSISTED_SELLING_IDEMPOTENCY_KEY_MIN_LENGTH).toBe(8)
    expect(ASSISTED_SELLING_IDEMPOTENCY_KEY_MAX_LENGTH).toBe(128)
    expect(assistedSellingProposalAuthorRequestSchema.safeParse({ ...body, idempotencyKey: 'x'.repeat(7) }).success).toBe(false)
    expect(assistedSellingProposalAuthorRequestSchema.safeParse({ ...body, idempotencyKey: 'x'.repeat(128) }).success).toBe(true)
    expect(assistedSellingProposalAuthorRequestSchema.safeParse({ ...body, idempotencyKey: 'x'.repeat(129) }).success).toBe(false)
    expect(assistedSellingProposalAuthorRequestSchema.safeParse({ lines: [line] }).success).toBe(false)
  })

  test('trims the note and caps it at 2000 characters', () => {
    expect(assistedSellingProposalAuthorRequestSchema.parse({ ...body, note: '  hi  ' }).note).toBe('hi')
    expect(assistedSellingProposalAuthorRequestSchema.safeParse({ ...body, note: 'x'.repeat(ASSISTED_SELLING_MESSAGE_MAX_LENGTH + 1) }).success).toBe(false)
  })

  test.each([['assortmentScope', { mode: 'all' }], ['buyerContext', {}], ['authoredByActorId', PRODUCT_ID], ['ttlSeconds', 3600]])(
    'refuses %s in the body (.strict())',
    (key, value) => {
      expect(assistedSellingProposalAuthorRequestSchema.safeParse({ ...body, [key]: value }).success).toBe(false)
    },
  )

  test('withdraw takes an optional version and nothing else', () => {
    expect(assistedSellingProposalWithdrawRequestSchema.parse({})).toEqual({})
    expect(assistedSellingProposalWithdrawRequestSchema.parse({ updatedAt: '2026-12-27T10:00:00.000Z' }).updatedAt).toBe('2026-12-27T10:00:00.000Z')
    expect(assistedSellingProposalWithdrawRequestSchema.safeParse({ reason: 'x' }).success).toBe(false)
  })

  test('re-author takes a key and an optional note, and no lines', () => {
    expect(assistedSellingProposalReauthorRequestSchema.parse({ idempotencyKey: 'key-12345678' })).toEqual({ idempotencyKey: 'key-12345678' })
    expect(assistedSellingProposalReauthorRequestSchema.safeParse({ idempotencyKey: 'key-12345678', lines: [line] }).success).toBe(false)
    expect(assistedSellingProposalReauthorRequestSchema.safeParse({}).success).toBe(false)
  })
})

import {
  isCartCustomerIdFilter,
  CART_APPROVAL_STATUS_LABELS,
  CART_CHANNEL_LABELS,
  CART_MERGE_ACTOR_LABELS,
  CART_MERGE_STRATEGY_LABELS,
  approvalBadgeState,
  cartCustomerText,
  formatCartQuantity,
  pickExactAmount,
  resolveCartCustomerLabel,
  toLastActivityRange,
  translateCartEnum,
} from '../adminCartDisplay'

const APPROVAL_ID = '5f1d6c2e-3a51-4f0e-9a7d-2b6f5f0c9e11'
const translate = (key: string, fallback?: string) => `${key}|${fallback ?? ''}`

describe('approvalBadgeState', () => {
  it.each([
    [{ requiresApproval: false, approvalId: null, awaitingApprovalSince: null }, 'none'],
    [{ requiresApproval: true, approvalId: null, awaitingApprovalSince: null }, 'required'],
    [{ requiresApproval: true, approvalId: APPROVAL_ID, awaitingApprovalSince: '2026-12-01T10:00:00.000Z' }, 'awaiting'],
    [{ requiresApproval: false, approvalId: APPROVAL_ID, awaitingApprovalSince: '2026-12-01T10:00:00.000Z' }, 'awaiting'],
    [{ requiresApproval: true, approvalId: APPROVAL_ID, awaitingApprovalSince: null }, 'decided'],
    [{ requiresApproval: false, approvalId: APPROVAL_ID, awaitingApprovalSince: null }, 'decided'],
    [{ requiresApproval: true, approvalId: APPROVAL_ID, awaitingApprovalSince: null, approvalStatus: 'rejected' }, 'rejected'],
    [{ requiresApproval: true, approvalId: APPROVAL_ID, awaitingApprovalSince: null, approvalStatus: 'approved' }, 'approved'],
    [{ requiresApproval: true, approvalId: APPROVAL_ID, awaitingApprovalSince: null, approvalStatus: 'expired' }, 'expired'],
    [{ requiresApproval: true, approvalId: APPROVAL_ID, awaitingApprovalSince: null, approvalStatus: 'withdrawn' }, 'withdrawn'],
    [{ requiresApproval: true, approvalId: APPROVAL_ID, awaitingApprovalSince: null, approvalStatus: 'pending' }, 'pending'],
    [{ requiresApproval: true, approvalId: APPROVAL_ID, awaitingApprovalSince: '2026-12-01T10:00:00.000Z', approvalStatus: 'pending' }, 'awaiting'],
    [{ requiresApproval: true, approvalId: APPROVAL_ID, awaitingApprovalSince: null, approvalStatus: 'unheard-of' }, 'decided'],
  ])('maps %j to %s', (input, expected) => {
    expect(approvalBadgeState(input)).toBe(expected)
  })

  it('never shows an approval state without an approvalId (#8415)', () => {
    for (const awaitingApprovalSince of [null, '2026-12-01T10:00:00.000Z']) {
      for (const approvalStatus of [undefined, 'approved', 'rejected', 'pending']) {
        expect(approvalBadgeState({ requiresApproval: true, approvalId: null, awaitingApprovalSince, approvalStatus })).toBe('required')
        expect(approvalBadgeState({ requiresApproval: false, approvalId: '', awaitingApprovalSince, approvalStatus })).toBe('none')
      }
    }
  })
})

describe('formatCartQuantity', () => {
  it('trims trailing zeros on the decimal string', () => {
    expect(formatCartQuantity('2.0000', 'en-US')).toBe('2')
    expect(formatCartQuantity('1.2500', 'en-US')).toBe('1.25')
    expect(formatCartQuantity('0.0001', 'en-US')).toBe('0.0001')
  })

  it('keeps the largest quantity exact, without a float round-trip', () => {
    expect(formatCartQuantity('999999999999.9999', 'en-US')).toBe('999,999,999,999.9999')
  })

  it('groups digits by locale (pl-PL)', () => {
    const formatted = formatCartQuantity('1234567.5000', 'pl-PL').replace(/\s/g, ' ')
    expect(formatted).toBe('1 234 567,5')
    expect(formatCartQuantity('999999999999.9999', 'pl-PL').replace(/\s/g, ' ')).toBe('999 999 999 999,9999')
  })

  it('returns an unparseable value as is and an absent value as empty', () => {
    expect(formatCartQuantity('n/a', 'en-US')).toBe('n/a')
    expect(formatCartQuantity(null, 'en-US')).toBe('')
  })
})

describe('pickExactAmount', () => {
  it('prefers the exact decimal string', () => {
    expect(pickExactAmount('1234567890123.4567', 1234567890123.46)).toBe('1234567890123.4567')
  })

  it('falls back to the display amount', () => {
    expect(pickExactAmount(undefined, 12.5)).toBe(12.5)
    expect(pickExactAmount('', '9.99')).toBe('9.99')
    expect(pickExactAmount(null, Number.NaN)).toBeNull()
    expect(pickExactAmount(undefined, undefined)).toBeNull()
  })
})

describe('toLastActivityRange', () => {
  it('turns calendar days into local start and end-of-day instants', () => {
    const range = toLastActivityRange({ from: '2026-12-01', to: '2026-12-02' })
    expect(range.lastActivityFrom).toBe(new Date(2026, 11, 1, 0, 0, 0, 0).toISOString())
    expect(range.lastActivityTo).toBe(new Date(2026, 11, 2, 23, 59, 59, 999).toISOString())
  })

  it('drops missing or malformed bounds', () => {
    expect(toLastActivityRange({ from: '2026-12-01' })).toEqual({ lastActivityFrom: new Date(2026, 11, 1).toISOString() })
    expect(toLastActivityRange({ from: 'yesterday', to: undefined })).toEqual({})
    expect(toLastActivityRange(null)).toEqual({})
  })
})

describe('resolveCartCustomerLabel', () => {
  it('prefers the name, then the e-mail, and never a raw id', () => {
    expect(resolveCartCustomerLabel({ customerId: APPROVAL_ID, customerName: 'Acme Ltd', email: 'buyer@acme.test' })).toEqual({ type: 'name', name: 'Acme Ltd', email: 'buyer@acme.test' })
    expect(resolveCartCustomerLabel({ customerId: APPROVAL_ID, customerName: null, email: 'buyer@acme.test' })).toEqual({ type: 'email', email: 'buyer@acme.test' })
    expect(resolveCartCustomerLabel({ customerId: APPROVAL_ID, customerName: null, email: null })).toEqual({ type: 'unknown' })
    expect(resolveCartCustomerLabel({ customerId: null, customerName: null, email: null })).toEqual({ type: 'guest' })
  })

  it('renders guest and unknown through locale keys', () => {
    expect(cartCustomerText({ type: 'guest' }, translate)).toBe('cart.admin.customer.guest|Guest')
    expect(cartCustomerText({ type: 'unknown' }, translate)).toBe('cart.admin.customer.unknown|Unknown customer')
  })
})

describe('translateCartEnum', () => {
  it('localizes every enum through a literal key', () => {
    expect(translateCartEnum(CART_CHANNEL_LABELS, 'pay_link', translate)).toBe('cart.admin.channels.payLink|Pay link')
    expect(translateCartEnum(CART_MERGE_STRATEGY_LABELS, 'keep_target', translate)).toBe('cart.admin.mergeStrategies.keepTarget|Customer cart kept')
    expect(translateCartEnum(CART_MERGE_ACTOR_LABELS, 'ai_agent', translate)).toBe('cart.admin.mergeActors.aiAgent|AI agent')
    expect(translateCartEnum(CART_APPROVAL_STATUS_LABELS, 'withdrawn', translate)).toBe('cart.admin.approvalStatuses.withdrawn|Withdrawn')
  })

  it('returns an unmapped value as is', () => {
    expect(translateCartEnum(CART_CHANNEL_LABELS, 'fax', translate)).toBe('fax')
    expect(translateCartEnum(CART_CHANNEL_LABELS, null, translate)).toBe('')
  })
})

describe('isCartCustomerIdFilter', () => {
  it('accepts only a full UUID', () => {
    expect(isCartCustomerIdFilter(' 2f9c0b9e-3b7d-4d8f-a8a2-0c4bbf5f1d01 ')).toBe(true)
    expect(isCartCustomerIdFilter('2f9c0b9e')).toBe(false)
    expect(isCartCustomerIdFilter('Jane Doe')).toBe(false)
  })
})

import {
  ASSISTED_SELLING_EVENTS_CLOCK_SKEW_MS,
  assistedSellingEventsQuerySchema,
  decodeAssistedSellingEventsCursor,
  encodeAssistedSellingEventsCursor,
  ifNoneMatchNamesCursor,
} from '../eventsCursor'

const AT = new Date('2026-12-23T16:00:00.123Z')

describe('the /thread/events cursor (spec §6.2, rev 6.9)', () => {
  it('is base64url of v1: and the ISO instant, and round-trips', () => {
    const cursor = encodeAssistedSellingEventsCursor(AT)
    expect(cursor).toBe(Buffer.from('v1:2026-12-23T16:00:00.123Z').toString('base64url'))
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(decodeAssistedSellingEventsCursor(cursor)).toEqual(AT)
  })

  it.each([
    ['a raw ISO instant', AT.toISOString()],
    ['another version', Buffer.from('v2:2026-12-23T16:00:00.123Z').toString('base64url')],
    ['no instant', Buffer.from('v1:').toString('base64url')],
    ['a non-ISO date', Buffer.from('v1:2026-12-23').toString('base64url')],
    ['an invalid date', Buffer.from('v1:2026-13-45T99:00:00.000Z').toString('base64url')],
    ['padding', `${Buffer.from('v1:2026-12-23T16:00:00.123Z').toString('base64')}==`],
    ['an empty string', ''],
  ])('rejects %s', (_label, value) => {
    expect(decodeAssistedSellingEventsCursor(value)).toBeNull()
  })

  it('validates since through the query schema', () => {
    expect(assistedSellingEventsQuerySchema.safeParse({}).success).toBe(true)
    expect(assistedSellingEventsQuerySchema.safeParse({ since: encodeAssistedSellingEventsCursor(AT) }).success).toBe(true)
    expect(assistedSellingEventsQuerySchema.safeParse({ since: 'nope' }).success).toBe(false)
  })

  it('allows 120 s of clock skew', () => {
    expect(ASSISTED_SELLING_EVENTS_CLOCK_SKEW_MS).toBe(120_000)
  })
})

describe('If-None-Match weak comparison', () => {
  const cursor = encodeAssistedSellingEventsCursor(AT)

  it.each([
    ['a strong tag', `"${cursor}"`],
    ['a weak tag', `W/"${cursor}"`],
    ['an unquoted value', cursor],
    ['a list', `"other", W/"${cursor}"`],
    ['a wildcard', '*'],
  ])('matches %s', (_label, header) => {
    expect(ifNoneMatchNamesCursor(header, cursor)).toBe(true)
  })

  it.each([
    ['no header', null],
    ['an empty header', ''],
    ['another tag', '"other"'],
    ['a list without it', '"a", W/"b"'],
  ])('misses %s', (_label, header) => {
    expect(ifNoneMatchNamesCursor(header, cursor)).toBe(false)
  })
})

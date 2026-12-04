import { isDealClosedForReopen } from '../dealReopen'

describe('isDealClosedForReopen', () => {
  it('uses a tenant-configured terminal alias for reopen eligibility', () => {
    const vocabulary = { won: ['signed'], lost: ['declined'], closed: ['archived'] }
    expect(isDealClosedForReopen({ status: 'signed', closureOutcome: null }, vocabulary)).toBe(true)
    expect(isDealClosedForReopen({ status: 'open', closureOutcome: null }, vocabulary)).toBe(false)
  })

  it.each(['win', ' Won ', 'lost', 'loose', 'Closed'])('accepts terminal status %s', (status) => {
    expect(isDealClosedForReopen({ status, closureOutcome: null })).toBe(true)
  })

  it.each(['open', 'qualification', null])('excludes active status %s without an outcome', (status) => {
    expect(isDealClosedForReopen({ status, closureOutcome: null })).toBe(false)
  })

  it.each(['won', 'lost'])('recognizes a stored %s outcome even with a custom status', (closureOutcome) => {
    expect(isDealClosedForReopen({ status: 'review', closureOutcome })).toBe(true)
  })
})

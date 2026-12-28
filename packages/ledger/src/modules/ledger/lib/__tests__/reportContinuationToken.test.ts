import { REPORT_TOKEN_TTL_SECONDS, fingerprintFromParts, issueReportToken, verifyReportToken } from '../reportContinuationToken'

const secret = 'unit-test-secret-unit-test-secret-0001'
const binding = { tenantId: 't-1', organizationId: 'o-1', principal: 'u-1', periodId: 'p-1', pageSize: 50 }
const now = new Date('2026-11-30T12:00:00Z')
const fingerprint = fingerprintFromParts({ headSequenceNumber: '42', scopeEpoch: '1', reportRevision: '0', fencedBaseCurrencyId: null, chart: 'c', periods: 'p', baseCurrency: 'b' })

describe('report continuation token', () => {
  const token = issueReportToken(binding, fingerprint, { secret, now })

  it('verifies for the same binding and fingerprint', () => {
    expect(verifyReportToken(token, binding, fingerprint, { secret, now })).toBe(true)
  })

  it('changes the fingerprint on a newer posting, a new epoch, a revision bump or a chart change', () => {
    expect(fingerprintFromParts({ headSequenceNumber: '42', scopeEpoch: '1', reportRevision: '1', fencedBaseCurrencyId: null, chart: 'c', periods: 'p', baseCurrency: 'b' })).not.toBe(fingerprint)
    expect(fingerprintFromParts({ headSequenceNumber: '43', scopeEpoch: '1', reportRevision: '0', fencedBaseCurrencyId: null, chart: 'c', periods: 'p', baseCurrency: 'b' })).not.toBe(fingerprint)
    expect(fingerprintFromParts({ headSequenceNumber: '42', scopeEpoch: '2', reportRevision: '0', fencedBaseCurrencyId: null, chart: 'c', periods: 'p', baseCurrency: 'b' })).not.toBe(fingerprint)
    expect(fingerprintFromParts({ headSequenceNumber: '42', scopeEpoch: '1', reportRevision: '0', fencedBaseCurrencyId: null, chart: 'c2', periods: 'p', baseCurrency: 'b' })).not.toBe(fingerprint)
  })

  it.each([
    ['tenant', { ...binding, tenantId: 't-2' }],
    ['organization', { ...binding, organizationId: 'o-2' }],
    ['principal', { ...binding, principal: 'u-2' }],
    ['period', { ...binding, periodId: 'p-2' }],
    ['page size', { ...binding, pageSize: 25 }],
  ])('rejects a token issued for another %s', (_label, other) => {
    expect(verifyReportToken(token, other, fingerprint, { secret, now })).toBe(false)
  })

  it('rejects a changed fingerprint', () => {
    expect(verifyReportToken(token, binding, 'other', { secret, now })).toBe(false)
  })

  it('rejects a token signed with another secret or tampered with', () => {
    expect(verifyReportToken(token, binding, fingerprint, { secret: `${secret}x`, now })).toBe(false)
    const [body, signature] = token.split('.')
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), o: 'o-2' })).toString('base64url')
    expect(verifyReportToken(`${forged}.${signature}`, { ...binding, organizationId: 'o-2' }, fingerprint, { secret, now })).toBe(false)
  })

  it('rejects an expired token and garbage', () => {
    const later = new Date(now.getTime() + (REPORT_TOKEN_TTL_SECONDS + 1) * 1000)
    expect(verifyReportToken(token, binding, fingerprint, { secret, now: later })).toBe(false)
    expect(verifyReportToken('nope', binding, fingerprint, { secret, now })).toBe(false)
    expect(verifyReportToken('a.b.c', binding, fingerprint, { secret, now })).toBe(false)
    expect(verifyReportToken('x'.repeat(3000), binding, fingerprint, { secret, now })).toBe(false)
  })
})

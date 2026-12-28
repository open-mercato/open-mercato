/** @jest-environment node */
import {
  CustomerSessionRejectedError,
  captureCustomerPasswordSessionProof,
  isCustomerSessionRejectedError,
  matchesCustomerPasswordSessionProof,
  type CustomerSessionEligibilityRow,
} from '@open-mercato/core/modules/customer_accounts/lib/sessionEligibility'

function baseRow(overrides: Partial<CustomerSessionEligibilityRow> = {}): CustomerSessionEligibilityRow {
  return {
    emailHash: 'email-hash-1',
    isActive: true,
    deletedAt: null,
    emailVerifiedAt: new Date('2026-01-01T00:00:00.000Z'),
    lockedUntil: null,
    passwordHash: '$2a$10$original-hash',
    sessionsRevokedAt: null,
    ...overrides,
  }
}

describe('customer_accounts sessionEligibility', () => {
  it('captures emailHash, passwordHash, and a defensive copy of sessionsRevokedAt', () => {
    const revokedAt = new Date('2026-05-01T12:00:00.000Z')
    const proof = captureCustomerPasswordSessionProof({
      emailHash: 'email-hash-1',
      passwordHash: '$2a$10$original-hash',
      sessionsRevokedAt: revokedAt,
    })

    revokedAt.setTime(0)

    expect(proof).toEqual({
      kind: 'password',
      emailHash: 'email-hash-1',
      passwordHash: '$2a$10$original-hash',
      sessionsRevokedAt: new Date('2026-05-01T12:00:00.000Z'),
    })
  })

  it('normalizes missing emailHash, passwordHash, and sessionsRevokedAt to null', () => {
    expect(captureCustomerPasswordSessionProof({ passwordHash: undefined, sessionsRevokedAt: undefined })).toEqual({
      kind: 'password',
      emailHash: null,
      passwordHash: null,
      sessionsRevokedAt: null,
    })
  })

  it('matches an eligible row whose emailHash, passwordHash, and sessionsRevokedAt are unchanged', () => {
    const revokedAt = new Date('2026-05-01T12:00:00.000Z')
    const proof = captureCustomerPasswordSessionProof({
      emailHash: 'email-hash-1',
      passwordHash: '$2a$10$original-hash',
      sessionsRevokedAt: revokedAt,
    })
    const nowMs = Date.parse('2026-05-02T00:00:00.000Z')

    expect(matchesCustomerPasswordSessionProof(baseRow({ sessionsRevokedAt: new Date(revokedAt.getTime()) }), proof, nowMs)).toBe(true)
    expect(matchesCustomerPasswordSessionProof(baseRow({ sessionsRevokedAt: revokedAt.toISOString() }), proof, nowMs)).toBe(true)
    expect(matchesCustomerPasswordSessionProof(
      baseRow({ sessionsRevokedAt: revokedAt, lockedUntil: new Date(nowMs - 1000) }),
      proof,
      nowMs,
    )).toBe(true)
  })

  it('rejects when emailHash changed after capture', () => {
    const proof = captureCustomerPasswordSessionProof({
      emailHash: 'email-hash-1',
      passwordHash: '$2a$10$original-hash',
      sessionsRevokedAt: null,
    })

    expect(matchesCustomerPasswordSessionProof(baseRow({ emailHash: 'email-hash-2' }), proof)).toBe(false)
    expect(matchesCustomerPasswordSessionProof(baseRow({ emailHash: null }), proof)).toBe(false)
  })

  it('rejects when passwordHash changed or proof has no passwordHash', () => {
    const proof = captureCustomerPasswordSessionProof({
      emailHash: 'email-hash-1',
      passwordHash: '$2a$10$original-hash',
      sessionsRevokedAt: null,
    })

    expect(matchesCustomerPasswordSessionProof(baseRow({ passwordHash: '$2a$10$new-hash' }), proof)).toBe(false)
    expect(matchesCustomerPasswordSessionProof(baseRow({ passwordHash: null }), proof)).toBe(false)

    const emptyProof = captureCustomerPasswordSessionProof({ passwordHash: null, sessionsRevokedAt: null })
    expect(matchesCustomerPasswordSessionProof(baseRow({ passwordHash: null }), emptyProof)).toBe(false)
  })

  it('rejects when sessionsRevokedAt changed even if passwordHash is unchanged', () => {
    const initialProof = captureCustomerPasswordSessionProof({
      emailHash: 'email-hash-1',
      passwordHash: '$2a$10$original-hash',
      sessionsRevokedAt: null,
    })
    expect(matchesCustomerPasswordSessionProof(
      baseRow({ sessionsRevokedAt: new Date('2026-05-01T12:00:00.000Z') }),
      initialProof,
    )).toBe(false)

    const stampedProof = captureCustomerPasswordSessionProof({
      emailHash: 'email-hash-1',
      passwordHash: '$2a$10$original-hash',
      sessionsRevokedAt: new Date('2026-05-01T12:00:00.000Z'),
    })
    expect(matchesCustomerPasswordSessionProof(
      baseRow({ sessionsRevokedAt: new Date('2026-05-01T12:00:00.001Z') }),
      stampedProof,
    )).toBe(false)
  })

  it('fails closed on invalid non-null timestamps for lockedUntil and sessionsRevokedAt', () => {
    const proof = captureCustomerPasswordSessionProof({
      emailHash: 'email-hash-1',
      passwordHash: '$2a$10$original-hash',
      sessionsRevokedAt: null,
    })
    const nowMs = Date.parse('2026-05-02T00:00:00.000Z')

    expect(matchesCustomerPasswordSessionProof(baseRow({ lockedUntil: new Date(Number.NaN) }), proof, nowMs)).toBe(false)
    expect(matchesCustomerPasswordSessionProof(baseRow({ lockedUntil: 'not-a-timestamp' }), proof, nowMs)).toBe(false)
    expect(matchesCustomerPasswordSessionProof(baseRow({ sessionsRevokedAt: new Date(Number.NaN) }), proof, nowMs)).toBe(false)
    expect(matchesCustomerPasswordSessionProof(baseRow({ sessionsRevokedAt: 'not-a-timestamp' }), proof, nowMs)).toBe(false)

    const malformedProof = captureCustomerPasswordSessionProof({
      emailHash: 'email-hash-1',
      passwordHash: '$2a$10$original-hash',
      sessionsRevokedAt: new Date(Number.NaN),
    })
    expect(matchesCustomerPasswordSessionProof(baseRow({ sessionsRevokedAt: null }), malformedProof, nowMs)).toBe(false)
  })

  it.each([
    ['soft-deleted', { deletedAt: new Date('2026-05-01T12:00:00.000Z') }],
    ['inactive', { isActive: false }],
    ['unverified email', { emailVerifiedAt: null }],
    ['actively locked', { lockedUntil: new Date('2026-05-02T00:15:00.000Z') }],
  ] as const)('rejects when the locked row is %s', (_label, overrides) => {
    const proof = captureCustomerPasswordSessionProof({
      emailHash: 'email-hash-1',
      passwordHash: '$2a$10$original-hash',
      sessionsRevokedAt: null,
    })
    const nowMs = Date.parse('2026-05-02T00:00:00.000Z')

    expect(matchesCustomerPasswordSessionProof(baseRow(overrides), proof, nowMs)).toBe(false)
  })

  it('identifies CustomerSessionRejectedError via its symbol marker', () => {
    const error = new CustomerSessionRejectedError()
    expect(isCustomerSessionRejectedError(error)).toBe(true)
    expect(isCustomerSessionRejectedError(new Error('other'))).toBe(false)
    expect(isCustomerSessionRejectedError(null)).toBe(false)
    expect(isCustomerSessionRejectedError('error')).toBe(false)
  })
})

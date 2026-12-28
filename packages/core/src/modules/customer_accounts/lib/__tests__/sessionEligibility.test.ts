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
  it('captures passwordHash and a defensive copy of sessionsRevokedAt', () => {
    const revokedAt = new Date('2026-05-01T12:00:00.000Z')
    const proof = captureCustomerPasswordSessionProof({
      passwordHash: '$2a$10$original-hash',
      sessionsRevokedAt: revokedAt,
    })

    revokedAt.setTime(0)

    expect(proof).toEqual({
      kind: 'password',
      passwordHash: '$2a$10$original-hash',
      sessionsRevokedAt: new Date('2026-05-01T12:00:00.000Z'),
    })
  })

  it('normalizes missing passwordHash and sessionsRevokedAt to null', () => {
    expect(captureCustomerPasswordSessionProof({ passwordHash: undefined, sessionsRevokedAt: undefined })).toEqual({
      kind: 'password',
      passwordHash: null,
      sessionsRevokedAt: null,
    })
  })

  it('matches an eligible row whose passwordHash and sessionsRevokedAt are unchanged', () => {
    const revokedAt = new Date('2026-05-01T12:00:00.000Z')
    const proof = captureCustomerPasswordSessionProof({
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

  it('rejects when passwordHash changed or proof has no passwordHash', () => {
    const proof = captureCustomerPasswordSessionProof({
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
      passwordHash: '$2a$10$original-hash',
      sessionsRevokedAt: null,
    })
    expect(matchesCustomerPasswordSessionProof(
      baseRow({ sessionsRevokedAt: new Date('2026-05-01T12:00:00.000Z') }),
      initialProof,
    )).toBe(false)

    const stampedProof = captureCustomerPasswordSessionProof({
      passwordHash: '$2a$10$original-hash',
      sessionsRevokedAt: new Date('2026-05-01T12:00:00.000Z'),
    })
    expect(matchesCustomerPasswordSessionProof(
      baseRow({ sessionsRevokedAt: new Date('2026-05-01T12:00:00.001Z') }),
      stampedProof,
    )).toBe(false)
  })

  it.each([
    ['soft-deleted', { deletedAt: new Date('2026-05-01T12:00:00.000Z') }],
    ['inactive', { isActive: false }],
    ['unverified email', { emailVerifiedAt: null }],
    ['actively locked', { lockedUntil: new Date('2026-05-02T00:15:00.000Z') }],
  ] as const)('rejects when the locked row is %s', (_label, overrides) => {
    const proof = captureCustomerPasswordSessionProof({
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

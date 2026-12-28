import type { CustomerUser } from '../data/entities'

const CUSTOMER_SESSION_REJECTED_MARKER = Symbol.for(
  '@open-mercato/customer_accounts/CustomerSessionRejectedError',
)

export type CustomerPasswordSessionProof = {
  kind: 'password'
  passwordHash: string | null
  sessionsRevokedAt: Date | null
}

export type CustomerSessionEligibilityRow = {
  isActive: boolean
  deletedAt: Date | string | null | undefined
  emailVerifiedAt: Date | string | null | undefined
  lockedUntil: Date | string | null | undefined
  passwordHash: string | null | undefined
  sessionsRevokedAt: Date | string | null | undefined
}

function toTimestampMs(value: Date | string | null | undefined): number | null {
  if (value == null) return null
  const ms = value instanceof Date ? value.getTime() : Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

export function captureCustomerPasswordSessionProof(
  user: Pick<CustomerUser, 'passwordHash' | 'sessionsRevokedAt'>,
): CustomerPasswordSessionProof {
  const revokedAtMs = toTimestampMs(user.sessionsRevokedAt as Date | string | null | undefined)
  return {
    kind: 'password',
    passwordHash: user.passwordHash ?? null,
    sessionsRevokedAt: revokedAtMs === null ? null : new Date(revokedAtMs),
  }
}

export function matchesCustomerPasswordSessionProof(
  currentUser: CustomerSessionEligibilityRow,
  proof: CustomerPasswordSessionProof,
  nowMs: number = Date.now(),
): boolean {
  if (currentUser.deletedAt != null) return false
  if (!currentUser.isActive) return false
  if (currentUser.emailVerifiedAt == null) return false
  const lockedUntilMs = toTimestampMs(currentUser.lockedUntil)
  if (lockedUntilMs !== null && lockedUntilMs > nowMs) return false
  if (proof.passwordHash === null || currentUser.passwordHash !== proof.passwordHash) return false
  return toTimestampMs(currentUser.sessionsRevokedAt) === toTimestampMs(proof.sessionsRevokedAt)
}

export class CustomerSessionRejectedError extends Error {
  readonly [CUSTOMER_SESSION_REJECTED_MARKER] = true

  constructor() {
    super('[internal] Customer session eligibility rejected')
    this.name = 'CustomerSessionRejectedError'
  }
}

export function isCustomerSessionRejectedError(error: unknown): error is CustomerSessionRejectedError {
  return error !== null
    && typeof error === 'object'
    && (error as Record<symbol, unknown>)[CUSTOMER_SESSION_REJECTED_MARKER] === true
}

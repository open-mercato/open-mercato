import type { MfaPrincipalType } from './mfa-principal'

export function mfaVerificationLockKey(
  tenantId: string,
  userId: string,
  principalType?: MfaPrincipalType,
): string {
  if (principalType === 'customer_user') {
    return `security:mfa:${tenantId}:${principalType}:${userId}`
  }
  return `security:mfa:${tenantId}:${userId}`
}

export function mfaVerificationLockKey(tenantId: string, userId: string): string {
  return `security:mfa:${tenantId}:${userId}`
}

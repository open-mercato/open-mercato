import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'

export const portalMfaEnrollmentIpRateLimitConfig = readEndpointRateLimitConfig('PORTAL_MFA_ENROLLMENT_IP', {
  points: 30,
  duration: 60,
  blockDuration: 60,
  keyPrefix: 'portal-mfa-enrollment-ip',
})

export const portalMfaEnrollmentPrincipalRateLimitConfig = readEndpointRateLimitConfig('PORTAL_MFA_ENROLLMENT', {
  points: 10,
  duration: 60,
  blockDuration: 120,
  keyPrefix: 'portal-mfa-enrollment',
})

export const portalMfaChallengeIpRateLimitConfig = readEndpointRateLimitConfig('PORTAL_MFA_CHALLENGE_IP', {
  points: 30,
  duration: 60,
  blockDuration: 60,
  keyPrefix: 'portal-mfa-challenge-ip',
})

export const portalMfaChallengePrincipalRateLimitConfig = readEndpointRateLimitConfig('PORTAL_MFA_CHALLENGE', {
  points: 20,
  duration: 60,
  blockDuration: 120,
  keyPrefix: 'portal-mfa-challenge',
})

export function portalMfaRateLimitIdentifier(tenantId: string, customerUserId: string): string {
  return `${tenantId}:${customerUserId}`
}

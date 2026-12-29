import { signAudienceJwt } from '@open-mercato/shared/lib/auth/jwt'

export type StaffSessionIdentity = {
  subject: string
  sessionId?: string | null
  tenantId: string | null
  organizationId: string | null
  email: string | null | undefined
  roles: string[]
}

type MfaState =
<<<<<<< HEAD
  | { stage: 'pending' }
=======
  | { stage: 'pending'; challengeId?: string; existingDeviceId?: string; recordsPasswordAttempt?: boolean }
>>>>>>> fd4f14c984 (fix(security): normalize staff recovery codes once and cap failed attempts (#14526))
  | {
      stage: 'verified'
      methods: string[]
      actorTenantId?: string
      actorOrgId?: string
      isSuperAdmin?: true
    }

export function issueStaffSessionToken(identity: StaffSessionIdentity, mfa?: MfaState): string {
  const claims = {
    sub: identity.subject,
    sid: identity.sessionId ?? undefined,
    tenantId: identity.tenantId,
    orgId: identity.organizationId,
    email: identity.email,
    roles: identity.roles,
  }

  if (!mfa) return signAudienceJwt('staff', claims)
  if (mfa.stage === 'pending') {
<<<<<<< HEAD
    return signAudienceJwt('staff', { ...claims, mfa_pending: true, mfa_verified: false }, 10 * 60)
=======
    return signAudienceJwt('staff', {
      ...claims,
      mfa_pending: true,
      mfa_verified: false,
      ...(mfa.challengeId ? { mfa_challenge_id: mfa.challengeId } : {}),
      ...(mfa.recordsPasswordAttempt ? { mfa_login_attempt: true } : {}),
      ...(mfa.existingDeviceId ? { mfa_existing_device: mfa.existingDeviceId } : {}),
    }, 10 * 60)
>>>>>>> fd4f14c984 (fix(security): normalize staff recovery codes once and cap failed attempts (#14526))
  }

  return signAudienceJwt('staff', {
    ...claims,
    mfa_pending: false,
    mfa_verified: true,
    mfa_methods: mfa.methods,
    actorTenantId: mfa.actorTenantId,
    actorOrgId: mfa.actorOrgId,
    isSuperAdmin: mfa.isSuperAdmin,
  })
}

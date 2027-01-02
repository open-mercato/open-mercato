import { LockMode } from '@mikro-orm/core'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { EmailChangeRequest, User } from '@open-mercato/core/modules/auth/data/entities'
import { computeEmailHash, emailHashLookupValues } from '@open-mercato/core/modules/auth/lib/emailHash'
import { sendStaffCredentialEmail } from '@open-mercato/core/modules/auth/lib/sendStaffCredentialEmail'
import { isStaffTenantActive } from '@open-mercato/core/modules/auth/lib/tenantEligibility'
import { generateAuthToken, hashAuthToken } from '@open-mercato/core/modules/auth/lib/tokenHash'

const logger = createLogger('auth').child({ component: 'profile-email-change' })

export const EMAIL_CHANGE_TOKEN_TTL_MS = 60 * 60 * 1000
export const EMAIL_CHANGE_TOKEN_PROOF = Symbol('auth.profile.emailChangeTokenProof')
export const PROFILE_PENDING_EMAIL_CHANGE = Symbol('auth.profile.pendingEmailChange')
const RAW_EMAIL_CHANGE_TOKEN_PATTERN = /^[0-9a-f]{64}$/

export type PendingEmailChangeCredentialProof = Readonly<{
  userId: string
  passwordHash: string
  tenantId: string | null
  organizationId: string | null
  previousEmailHash: string | null
}>

export type ProfilePendingEmailChangeRequest = {
  readonly newEmail: string
  readonly expectedScope: Readonly<{
    userId: string
    tenantId: string | null
    organizationId: string | null
    previousEmailHash: string | null
  }>
  created?: CreatedEmailChangeRequest
}

export type EmailChangeTokenProof = {
  requestId: string
  userId: string
  tokenHash: string
  tenantId: string | null
  organizationId: string | null
  newEmail: string
  previousEmailHash: string | null
}

export type PendingEmailChangeView = {
  newEmail: string
  expiresAt: Date
}

export type CreatedEmailChangeRequest = {
  rawToken: string
  record: EmailChangeRequest
}

export type ResolvedEmailChangeRequest = {
  request: EmailChangeRequest
  user: User
  userId: string
  tenantId: string | null
  organizationId: string | null
  newEmail: string
  previousEmail: string
  tokenHash: string
}

export function isWellFormedEmailChangeToken(raw: string | null | undefined): raw is string {
  return typeof raw === 'string' && RAW_EMAIL_CHANGE_TOKEN_PATTERN.test(raw)
}

function normalizeScopeId(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

export function resolveEmailChangeUserId(request: Pick<EmailChangeRequest, 'user'>): string | null {
  const ref = request.user as unknown as { id?: string } | string | null | undefined
  if (typeof ref === 'string' && ref.length > 0) return ref
  if (ref && typeof ref === 'object' && typeof ref.id === 'string' && ref.id.length > 0) return ref.id
  return null
}

export function doesPreviousEmailMatch(user: Pick<User, 'email' | 'emailHash'>, previousEmailHash: string | null | undefined): boolean {
  if (!previousEmailHash) return true
  if (typeof user.emailHash === 'string' && user.emailHash === previousEmailHash) return true
  if (typeof user.email === 'string' && user.email.length > 0) {
    return emailHashLookupValues(user.email).includes(previousEmailHash)
  }
  return false
}

/**
 * When a browser/API caller is already authenticated, refuse a token belonging to
 * a different user, tenant, or organization. Unauthenticated callers remain allowed
 * so users can open the confirmation link from another device or browser.
 */
export function doesSessionMatchEmailChange(
  auth: AuthContext | null,
  scope: { userId: string; tenantId: string | null; organizationId: string | null },
): boolean {
  if (!auth) return true
  if (auth.isApiKey) return false
  if (!auth.sub || auth.sub.toLowerCase() !== scope.userId.toLowerCase()) return false
  const actorTenantId = normalizeScopeId(auth.actorTenantId) ?? normalizeScopeId(auth.tenantId)
  if (actorTenantId !== null && actorTenantId !== scope.tenantId) return false
  const actorOrgId = normalizeScopeId(auth.actorOrgId) ?? normalizeScopeId(auth.orgId)
  if (actorOrgId !== null && scope.organizationId !== null && actorOrgId !== scope.organizationId) return false
  return true
}

export async function createPendingEmailChangeRequest(
  em: EntityManager,
  input: {
    user: Pick<User, 'id' | 'email' | 'emailHash' | 'tenantId' | 'organizationId'>
    newEmail: string
    credentialProof: PendingEmailChangeCredentialProof
    now?: Date
    inTransaction?: boolean
    lockedUser?: User
  },
): Promise<CreatedEmailChangeRequest> {
  const now = input.now ?? new Date()
  const rawToken = generateAuthToken()
  const tokenHash = hashAuthToken(rawToken)
  const newEmailHash = computeEmailHash(input.newEmail)
  const proof = input.credentialProof
  const previousEmailHash = proof.previousEmailHash ?? input.user.emailHash ?? computeEmailHash(String(input.user.email))
  const tenantId = proof.tenantId
  const organizationId = proof.organizationId
  const expiresAt = new Date(now.getTime() + EMAIL_CHANGE_TOKEN_TTL_MS)

  const persistRequest = async (txEm: EntityManager): Promise<EmailChangeRequest> => {
    const lockedUser = input.lockedUser ?? await findOneWithDecryption(
      txEm,
      User,
      { id: String(input.user.id), deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      { tenantId, organizationId },
    )
    const credentialValid = Boolean(
      lockedUser
      && !lockedUser.deletedAt
      && String(lockedUser.id) === proof.userId
      && lockedUser.passwordHash
      && lockedUser.passwordHash === proof.passwordHash,
    )
    if (!credentialValid || !lockedUser) {
      const { translate } = await resolveTranslations()
      const message = translate('auth.profile.form.errors.currentPasswordInvalid', 'Current password is incorrect.')
      throw new CrudHttpError(400, {
        error: message,
        issues: [{ path: ['currentPassword'], message }],
      })
    }
    const lockedTenantId = lockedUser.tenantId ? String(lockedUser.tenantId) : null
    const lockedOrganizationId = lockedUser.organizationId ? String(lockedUser.organizationId) : null
    const eligible = Boolean(
      lockedUser.isConfirmed === true
      && (!lockedUser.kind || lockedUser.kind === 'human')
      && lockedTenantId === proof.tenantId
      && lockedOrganizationId === proof.organizationId
      && doesPreviousEmailMatch(lockedUser, previousEmailHash)
      && await isStaffTenantActive(txEm, lockedTenantId),
    )
    if (!eligible) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(400, {
        error: translate('auth.profile.form.errors.invalid', 'Invalid profile update.'),
      })
    }
    await txEm.nativeUpdate(
      EmailChangeRequest,
      { user: String(lockedUser.id), usedAt: null },
      { usedAt: now },
    )
    const row = txEm.create(EmailChangeRequest, {
      user: lockedUser,
      tenantId: lockedTenantId,
      organizationId: lockedOrganizationId,
      newEmail: input.newEmail,
      newEmailHash,
      previousEmailHash: lockedUser.emailHash ?? previousEmailHash,
      token: tokenHash,
      expiresAt,
      usedAt: null,
      createdAt: now,
    })
    await txEm.persist(row).flush()
    return row
  }

  const record = !input.inTransaction && typeof em.transactional === 'function'
    ? await em.transactional(persistRequest)
    : await persistRequest(em)

  return { rawToken, record }
}

export async function revokeEmailChangeRequest(em: EntityManager, requestId: string): Promise<void> {
  if (!requestId || typeof em.nativeDelete !== 'function') return
  try {
    await em.nativeDelete(EmailChangeRequest, { id: requestId })
  } catch (err) {
    logger.error('Failed to revoke undelivered email change request', { err })
    reportTelemetryError(
      new Error('[internal] Failed to revoke undelivered email change request'),
      { module: 'auth', code: 'auth.profile_email_change_revoke_failed' },
    )
  }
}

export async function findActivePendingEmailChange(
  em: EntityManager,
  user: Pick<User, 'id' | 'tenantId' | 'organizationId'>,
  now: Date = new Date(),
): Promise<PendingEmailChangeView | null> {
  const tenantId = user.tenantId ? String(user.tenantId) : null
  const organizationId = user.organizationId ? String(user.organizationId) : null
  const row = await findOneWithDecryption(
    em,
    EmailChangeRequest,
    {
      user: String(user.id),
      usedAt: null,
      expiresAt: { $gt: now },
    } as FilterQuery<EmailChangeRequest>,
    { orderBy: { createdAt: 'DESC' } },
    { tenantId, organizationId },
  )
  if (!row || typeof row.newEmail !== 'string' || !(row.expiresAt instanceof Date)) {
    return null
  }
  return { newEmail: row.newEmail, expiresAt: row.expiresAt }
}

export async function findUsableEmailChangeRequestByToken(
  em: EntityManager,
  rawToken: string,
  now: Date = new Date(),
): Promise<ResolvedEmailChangeRequest | null> {
  if (!isWellFormedEmailChangeToken(rawToken)) return null
  const tokenHash = hashAuthToken(rawToken)
  const request = await findOneWithDecryption(
    em,
    EmailChangeRequest,
    {
      token: tokenHash,
      usedAt: null,
      expiresAt: { $gt: now },
    } as FilterQuery<EmailChangeRequest>,
    undefined,
    { tenantId: null, organizationId: null },
  )
  if (!request || typeof request.newEmail !== 'string' || !(request.expiresAt instanceof Date)) {
    return null
  }
  if (request.usedAt !== null && request.usedAt !== undefined) return null
  if (request.expiresAt <= now) return null

  const userId = resolveEmailChangeUserId(request)
  if (!userId) return null

  const requestTenantId = request.tenantId ? String(request.tenantId) : null
  const requestOrgId = request.organizationId ? String(request.organizationId) : null

  const user = await findOneWithDecryption(
    em,
    User,
    { id: userId, deletedAt: null },
    undefined,
    { tenantId: requestTenantId, organizationId: requestOrgId },
  )
  if (!user || user.deletedAt) return null
  if (user.isConfirmed !== true) return null
  if (user.kind && user.kind !== 'human') return null
  if (!user.passwordHash) return null

  const userTenantId = user.tenantId ? String(user.tenantId) : null
  const userOrgId = user.organizationId ? String(user.organizationId) : null
  if (userTenantId !== requestTenantId || userOrgId !== requestOrgId) return null
  if (!(await isStaffTenantActive(em, userTenantId))) return null
  if (!doesPreviousEmailMatch(user, request.previousEmailHash)) return null

  return {
    request,
    user,
    userId,
    tenantId: userTenantId,
    organizationId: userOrgId,
    newEmail: String(request.newEmail),
    previousEmail: String(user.email),
    tokenHash,
  }
}

export async function notifyPreviousEmailChangeRequested(
  em: EntityManager,
  previous: { id: string; email: string; tenantId: string | null; organizationId: string | null },
  translate: (key: string, fallback: string) => string,
): Promise<void> {
  try {
    await sendStaffCredentialEmail(em, previous.id, {
      to: previous.email,
      subject: translate('auth.profile.emailChangeRequested.subject', 'Email address change requested'),
      text: translate(
        'auth.profile.emailChangeRequested.body',
        'A request was made to change your account email address. Your current sign-in email remains active until the new address is confirmed. If you did not make this request, change your password or contact your administrator immediately.',
      ),
      tenantId: previous.tenantId ?? undefined,
      organizationId: previous.organizationId,
    })
  } catch {
    logger.error('Profile email change request notice failed', { code: 'auth.profile_email_request_notice_failed' })
    reportTelemetryError(
      new Error('[internal] Profile email change request notice failed'),
      { module: 'auth', code: 'auth.profile_email_request_notice_failed' },
    )
  }
}

export async function notifyPreviousEmailChanged(
  em: EntityManager,
  previous: { id: string; email: string; tenantId: string | null; organizationId: string | null },
  translate: (key: string, fallback: string) => string,
): Promise<void> {
  try {
    await sendStaffCredentialEmail(em, previous.id, {
      to: previous.email,
      subject: translate('auth.profile.emailChanged.subject', 'Your account email was changed'),
      text: translate(
        'auth.profile.emailChanged.body',
        'Your account email address was changed and existing sessions were signed out. If you did not make this change, contact your administrator immediately.',
      ),
      tenantId: previous.tenantId ?? undefined,
      organizationId: previous.organizationId,
    })
  } catch {
    logger.error('Profile email change notice failed', { code: 'auth.profile_email_notice_failed' })
    reportTelemetryError(
      new Error('[internal] Profile email change notice failed'),
      { module: 'auth', code: 'auth.profile_email_notice_failed' },
    )
  }
}

import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import type { RecordLockService } from '../lib/recordLockService'

type RecordLocksAuth = NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>> & {
  sub: string
  tenantId: string
}

export type RecordLocksApiContext = {
  container: Awaited<ReturnType<typeof createRequestContainer>>
  auth: RecordLocksAuth
  organizationId: string | null
  hasReadScope: boolean
  organizationScope?: OrganizationScope
  recordLockService: RecordLockService
}

export async function resolveRecordLocksApiContext(req: Request): Promise<RecordLocksApiContext | Response> {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub || !auth.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const { organizationId, scope } = await resolveFeatureCheckContext({
    container,
    auth,
    request: req,
  })
  if (isExplicitlyEmptyOrganizationScope(scope)) {
    return jsonError('Forbidden', 403)
  }

  const recordLockService = container.resolve<RecordLockService>('recordLockService')

  return {
    container,
    auth: auth as RecordLocksAuth,
    organizationId,
    hasReadScope: !scope.selectionRejected,
    organizationScope: scope,
    recordLockService,
  }
}

export function jsonError(error: string, status = 400, extras?: Record<string, unknown>) {
  return NextResponse.json({ error, ...(extras ?? {}) }, { status })
}

export function resolveRequestIp(request: Request): string | null {
  const direct = request.headers.get('x-real-ip')?.trim()
  if (direct) return direct
  const forwarded = request.headers.get('x-forwarded-for')?.trim()
  if (!forwarded) return null
  const first = forwarded.split(',')[0]?.trim()
  return first || null
}

export type RedactableLockPayload = {
  lockedByUserId?: string
  lockedByIp?: string | null
  lockedByName?: string | null
  lockedByEmail?: string | null
  participants?: Array<{
    userId: string
    lockedByIp?: string | null
    lockedByName?: string | null
    lockedByEmail?: string | null
    lockedAt: string
    lastHeartbeatAt: string
    expiresAt: string
  }>
  activeParticipantCount?: number
}

function maskEmail(email: string | null | undefined): string | null {
  if (typeof email !== 'string') return null
  const normalized = email.trim().toLowerCase()
  const atIndex = normalized.indexOf('@')
  if (atIndex <= 0 || atIndex === normalized.length - 1) return null
  const local = normalized.slice(0, atIndex)
  const domain = normalized.slice(atIndex + 1)
  const dotIndex = domain.indexOf('.')
  if (dotIndex <= 0 || dotIndex === domain.length - 1) return null
  const domainName = domain.slice(0, dotIndex)
  const domainSuffix = domain.slice(dotIndex)
  return `${local.slice(0, Math.min(2, local.length))}**@${domainName.slice(0, Math.min(4, domainName.length))}**${domainSuffix}`
}

export function redactLockPersonalDataSync(
  lock: RedactableLockPayload | null | undefined,
  userById: ReadonlyMap<string, { email?: string | null }> = new Map(),
): RedactableLockPayload | null {
  if (!lock) return null
  const participants = (lock.participants ?? []).map((participant) => {
    const { lockedByIp, lockedByName, lockedByEmail, ...rest } = participant
    const maskedEmail = maskEmail(userById.get(participant.userId)?.email ?? null)
    return { ...rest, ...(maskedEmail ? { lockedByEmail: maskedEmail } : {}) }
  })
  const { lockedByIp, lockedByName, lockedByEmail, ...rest } = lock
  const maskedOwnerEmail = maskEmail(
    typeof lock.lockedByUserId === 'string' ? (userById.get(lock.lockedByUserId)?.email ?? null) : null,
  )
  return {
    ...rest,
    lockedByIp: null,
    lockedByName: null,
    lockedByEmail: maskedOwnerEmail,
    participants,
    activeParticipantCount: lock.activeParticipantCount ?? participants.length,
  }
}

export async function redactLockPersonalData(
  em: EntityManager,
  lock: RedactableLockPayload | null | undefined,
  scope: { tenantId: string; organizationId: string | null },
): Promise<RedactableLockPayload | null> {
  if (!lock) return null
  const userIds = new Set<string>()
  if (typeof lock.lockedByUserId === 'string' && lock.lockedByUserId.trim().length > 0) {
    userIds.add(lock.lockedByUserId)
  }
  for (const participant of lock.participants ?? []) {
    if (typeof participant.userId === 'string' && participant.userId.trim().length > 0) {
      userIds.add(participant.userId)
    }
  }
  const users = userIds.size
    ? await findWithDecryption(em, User, {
      id: { $in: Array.from(userIds) },
      deletedAt: null,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    }, { fields: ['id', 'email'] }, scope)
    : []
  const userById = new Map(users.map((user) => [user.id, user]))
  return redactLockPersonalDataSync(lock, userById)
}

export async function recordLockNotFoundResponse() {
  const { translate } = await resolveTranslations()
  return NextResponse.json({
    error: translate('record_locks.errors.not_found', 'Record not found'),
    code: 'record_not_found',
    allowForceUnlock: false,
    lock: null,
  }, { status: 404 })
}

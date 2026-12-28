import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { getAllOptimisticLockReaders } from '@open-mercato/shared/lib/crud/optimistic-lock-store'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { RecordLockMutationValidationInput, RecordLockValidationResult } from '../../lib/recordLockService'
import { recordLockErrorSchema, recordLockValidateResponseSchema } from '../../data/validators'
import { jsonError, resolveRecordLocksApiContext, type RecordLocksApiContext } from '../utils'

const validateSchema = z.object({
  resourceKind: z.string().trim().min(1),
  resourceId: z.string().trim().min(1),
  method: z.enum(['PUT', 'DELETE']).default('PUT'),
  token: z.string().trim().min(1).optional(),
  baseLogId: z.string().uuid().optional(),
  conflictId: z.string().uuid().optional(),
  resolution: z.enum(['normal', 'accept_mine', 'merged']).default('normal'),
  mutationPayload: z.record(z.string(), z.unknown()).nullable().optional(),
})

type LockPayload = {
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
  const localPrefix = local.slice(0, Math.min(2, local.length))
  const domainPrefix = domainName.slice(0, Math.min(4, domainName.length))
  return `${localPrefix}**@${domainPrefix}**${domainSuffix}`
}

async function redactPersonalData(
  em: EntityManager,
  lock: LockPayload | null | undefined,
  scope: { tenantId: string; organizationId: string | null },
): Promise<LockPayload | null> {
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
    ? await em.find(User, {
      id: { $in: Array.from(userIds) },
      deletedAt: null,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
    : []
  const userById = new Map(users.map((user) => [user.id, user]))

  const participants = (lock.participants ?? []).map((participant) => {
    const { lockedByIp, lockedByName, lockedByEmail, ...rest } = participant
    const maskedEmail = maskEmail(userById.get(participant.userId)?.email ?? null)
    return {
      ...rest,
      ...(maskedEmail ? { lockedByEmail: maskedEmail } : {}),
    }
  })

  const { lockedByIp, lockedByName, lockedByEmail, lockedByUserId, ...rest } = lock
  const maskedOwnerEmail = maskEmail(
    lockedByUserId ? (userById.get(lockedByUserId)?.email ?? null) : null,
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

async function resolveReviewedSalesVersion(
  context: RecordLocksApiContext,
  input: RecordLockMutationValidationInput,
  result: RecordLockValidationResult,
  em: EntityManager,
): Promise<string | null> {
  if (
    result.ok
    || result.code !== 'record_lock_conflict'
    || !result.conflict?.canOverrideIncoming
    || result.conflict.resourceKind !== input.resourceKind
    || result.conflict.resourceId !== input.resourceId
    || !input.organizationId
    || (input.resourceKind !== 'sales.order' && input.resourceKind !== 'sales.quote')
  ) return null

  const readVersion = getAllOptimisticLockReaders()[input.resourceKind]
  if (!readVersion) return null

  try {
    const rbac = context.container.resolve<RbacService>('rbacService')
    const viewFeature = input.resourceKind === 'sales.order' ? 'sales.orders.view' : 'sales.quotes.view'
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
    if (!await rbac.userHasAllFeatures(input.userId, [viewFeature], scope)) return null

    const version = await readVersion(em, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      resourceKind: input.resourceKind,
      resourceId: input.resourceId,
    })
    if (!version) return null
    const reviewed = await context.recordLockService.canKeepMineOverrideStaleVersion({
      ...input,
      headers: { ...input.headers, conflictId: result.conflict.id, resolution: 'accept_mine' },
    }, version)
    return reviewed ? version : null
  } catch (error) {
    reportTelemetryError(error, { module: 'record_locks', code: 'record_locks.reviewed_version_unavailable' })
    return null
  }
}

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['record_locks.view'] },
}

export async function POST(req: Request) {
  const ctxOrResponse = await resolveRecordLocksApiContext(req)
  if (ctxOrResponse instanceof Response) return ctxOrResponse

  if (!ctxOrResponse.hasReadScope) {
    const { translate } = await resolveTranslations()
    return jsonError(translate('api.errors.forbidden', 'Forbidden'), 403)
  }

  const body = await req.json().catch(() => ({}))
  const parsed = validateSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid validate payload', details: parsed.error.issues }, { status: 400 })
  }

  const target = {
    tenantId: ctxOrResponse.auth.tenantId,
    organizationId: ctxOrResponse.organizationId,
    userId: ctxOrResponse.auth.sub,
    resourceKind: parsed.data.resourceKind,
    resourceId: parsed.data.resourceId,
  }

  if (!await ctxOrResponse.recordLockService.canReadTarget(target)) {
    const { translate } = await resolveTranslations()
    return jsonError(translate('record_locks.errors.not_found', 'Record not found'), 404, { code: 'record_not_found' })
  }

  const input: RecordLockMutationValidationInput = {
    ...target,
    organizationScope: ctxOrResponse.organizationScope,
    method: parsed.data.method,
    headers: {
      resourceKind: parsed.data.resourceKind,
      resourceId: parsed.data.resourceId,
      token: parsed.data.token,
      baseLogId: parsed.data.baseLogId,
      conflictId: parsed.data.conflictId,
      resolution: parsed.data.resolution,
    },
    mutationPayload: parsed.data.mutationPayload ?? null,
  }
  const result = await ctxOrResponse.recordLockService.validateMutation(input)

  const em = ctxOrResponse.container.resolve<EntityManager>('em').fork()
  const lock = await redactPersonalData(em, (result as { lock?: LockPayload | null }).lock ?? null, {
    tenantId: ctxOrResponse.auth.tenantId,
    organizationId: ctxOrResponse.organizationId ?? null,
  })
  const reviewedVersion = await resolveReviewedSalesVersion(ctxOrResponse, input, result, em)
  const headers = { 'Cache-Control': 'no-store', ...(reviewedVersion ? { [OPTIMISTIC_LOCK_HEADER_NAME]: reviewedVersion } : {}) }
  return NextResponse.json({ ...result, lock }, { headers })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Record Locks',
  summary: 'Validate lock state before mutation',
  methods: {
    POST: {
      summary: 'Preflight lock validation for save/delete',
      requestBody: {
        contentType: 'application/json',
        schema: validateSchema,
      },
      responses: [
        { status: 200, description: 'Validation result', schema: recordLockValidateResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid payload', schema: recordLockErrorSchema },
        { status: 401, description: 'Unauthorized', schema: recordLockErrorSchema },
        { status: 403, description: 'Organization scope denied', schema: recordLockErrorSchema },
        {
          status: 404,
          description: 'Record unavailable',
          schema: recordLockErrorSchema.extend({ code: z.literal('record_not_found') }),
        },
      ],
    },
  },
}

import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  assertExplicitBodyScopeMatches,
  resolveAuthorizedSelfReadScope,
  resolveAuthorizedSingleOrgScope,
  type AuthorizedSelfReadScope,
} from '../../../lib/authorizedOrgScope'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import type { CommandRuntimeContext, CommandBus } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { parseScopedCommandInput } from '@open-mercato/shared/lib/api/scoped'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { StaffTeamMember } from '../../../data/entities'
import {
  staffTeamMemberSelfCreateSchema,
  type StaffTeamMemberSelfCreateInput,
  type StaffTeamMemberCreateInput,
} from '../../../data/validators'
import {
  runStaffMutationGuardAfterSuccess,
  runStaffMutationGuards,
} from '../../guards'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

const logger = createLogger('staff')

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['staff.leave_requests.send'] },
  POST: { requireAuth: true, requireFeatures: ['staff.leave_requests.send'] },
}

async function buildReadContext(
  req: Request
): Promise<{
  container: CommandRuntimeContext['container']
  resolvedRead: AuthorizedSelfReadScope | null
}> {
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()
  if (!auth) throw new CrudHttpError(401, { error: translate('staff.errors.unauthorized', 'Unauthorized') })
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const resolvedRead = resolveAuthorizedSelfReadScope({
    scope,
    auth,
    request: req,
    translate,
  })
  return { container, resolvedRead }
}

async function buildWriteContext(
  req: Request
): Promise<{
  ctx: CommandRuntimeContext
  translate: (key: string, fallback?: string) => string
  resolvedScope: { tenantId: string; organizationId: string }
}> {
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()
  if (!auth) throw new CrudHttpError(401, { error: translate('staff.errors.unauthorized', 'Unauthorized') })
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const resolved = await resolveAuthorizedSingleOrgScope({
    container,
    scope,
    auth,
    request: req,
    translate,
  })
  const ctx: CommandRuntimeContext = {
    container,
    auth: resolved.scopedAuth,
    organizationScope: resolved.organizationScope,
    selectedOrganizationId: resolved.organizationId,
    organizationIds: resolved.organizationIds,
    request: req,
  }
  return {
    ctx,
    translate,
    resolvedScope: { tenantId: resolved.tenantId, organizationId: resolved.organizationId },
  }
}

const selfMemberResponseSchema = z.object({
  member: z
    .object({
      id: z.string().uuid(),
      displayName: z.string(),
      userId: z.string().uuid().nullable(),
      organizationId: z.string().uuid().optional(),
      teamId: z.string().uuid().nullable(),
      availabilityRuleSetId: z.string().uuid().nullable(),
    })
    .nullable(),
})

export async function GET(req: Request) {
  try {
    const { container, resolvedRead } = await buildReadContext(req)
    if (!resolvedRead) return NextResponse.json({ member: null })
    const { tenantId, preferredOrganizationId: preferredId, allowedOrganizationIds: allowedIds, scopedAuth } = resolvedRead
    if (!scopedAuth.sub) return NextResponse.json({ member: null })
    const remainingIds = allowedIds?.filter((id) => id !== preferredId) ?? null
    const em = container.resolve<EntityManager>('em')
    const memberFilter = { userId: scopedAuth.sub, tenantId, deletedAt: null }
    const preferred = preferredId ? await findOneWithDecryption(
      em,
      StaffTeamMember,
      { ...memberFilter, organizationId: preferredId },
      undefined,
      { tenantId, organizationId: preferredId },
    ) : null
    const fallbackOrganization = remainingIds ? { $in: remainingIds } : preferredId ? { $ne: preferredId } : null
    const member = preferred ?? (remainingIds?.length === 0 ? null : await findOneWithDecryption(
      em,
      StaffTeamMember,
      { ...memberFilter, ...(fallbackOrganization ? { organizationId: fallbackOrganization } : {}) },
      { orderBy: { id: 'asc' } },
      { tenantId },
    ))
    if (!member) return NextResponse.json({ member: null })
    return NextResponse.json({
      member: {
        id: member.id,
        displayName: member.displayName,
        userId: member.userId ?? null,
        organizationId: member.organizationId,
        teamId: member.teamId ?? null,
        availabilityRuleSetId: member.availabilityRuleSetId ?? null,
      },
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, {
        status: err.status,
        ...(err.headers ? { headers: err.headers } : {}),
      })
    }
    logger.error('staff.teamMembers.self.load failed', { err })
    return NextResponse.json({ member: null })
  }
}

export async function POST(req: Request) {
  try {
    const { ctx, translate, resolvedScope } = await buildWriteContext(req)
    const auth = ctx.auth
    if (!auth?.sub) throw new CrudHttpError(401, { error: translate('staff.errors.unauthorized', 'Unauthorized') })
    const rawBody = await req.json().catch(() => ({}))
    const body = assertExplicitBodyScopeMatches(rawBody, resolvedScope, translate)
    const parsed = parseScopedCommandInput(staffTeamMemberSelfCreateSchema, body, ctx, translate)
    const em = ctx.container.resolve<EntityManager>('em')
    const existing = await findOneWithDecryption(
      em,
      StaffTeamMember,
      {
        userId: auth.sub,
        tenantId: resolvedScope.tenantId,
        organizationId: resolvedScope.organizationId,
        deletedAt: null,
      },
      undefined,
      { tenantId: resolvedScope.tenantId, organizationId: resolvedScope.organizationId },
    )
    if (existing) {
      throw new CrudHttpError(409, { error: translate('staff.teamMembers.self.exists', 'Team member profile already exists.') })
    }

    const tenantId = resolvedScope.tenantId
    const organizationId = resolvedScope.organizationId
    const guardResult = await runStaffMutationGuards(
      ctx.container,
      {
        tenantId,
        organizationId,
        userId: auth.sub,
        resourceKind: 'staff.team_member',
        resourceId: auth.sub,
        operation: 'create',
        requestMethod: req.method,
        requestHeaders: req.headers,
        mutationPayload: parsed,
      },
    )
    if (!guardResult.ok) {
      return NextResponse.json(
        guardResult.errorBody ?? { error: 'Operation blocked by guard' },
        { status: guardResult.errorStatus ?? 422 },
      )
    }

    const commandBus = (ctx.container.resolve('commandBus') as CommandBus)
    const selfInput: StaffTeamMemberCreateInput = {
      ...parsed,
      userId: auth.sub,
      teamId: null,
      roleIds: [],
      tags: [],
      availabilityRuleSetId: null,
      isActive: true,
    }
    const { result, logEntry } = await commandBus.execute<StaffTeamMemberCreateInput, { memberId: string }>(
      'staff.team-members.create',
      {
        input: selfInput,
        ctx,
      },
    )

    if (guardResult.afterSuccessCallbacks.length) {
      await runStaffMutationGuardAfterSuccess(guardResult.afterSuccessCallbacks, {
        tenantId,
        organizationId,
        userId: auth.sub,
        resourceKind: 'staff.team_member',
        resourceId: result?.memberId ?? auth.sub,
        operation: 'create',
        requestMethod: req.method,
        requestHeaders: req.headers,
      })
    }

    const response = NextResponse.json({ id: result?.memberId ?? null }, { status: 201 })
    if (logEntry?.undoToken && logEntry?.id && logEntry?.commandId) {
      response.headers.set(
        'x-om-operation',
        serializeOperationMetadata({
          id: logEntry.id,
          undoToken: logEntry.undoToken,
          commandId: logEntry.commandId,
          actionLabel: logEntry.actionLabel ?? null,
          resourceKind: logEntry.resourceKind ?? 'staff.team_member',
          resourceId: logEntry.resourceId ?? result?.memberId ?? null,
          executedAt: logEntry.createdAt instanceof Date ? logEntry.createdAt.toISOString() : undefined,
        }),
      )
    }
    return response
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, {
        status: err.status,
        ...(err.headers ? { headers: err.headers } : {}),
      })
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    const { translate } = await resolveTranslations()
    logger.error('staff.teamMembers.self.create failed', { err })
    return NextResponse.json({ error: translate('staff.teamMembers.form.errors.create', 'Failed to create team member.') }, { status: 400 })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Staff',
  summary: 'Self team member profile',
  methods: {
    GET: {
      summary: 'Get current user team member profile',
      description: 'Returns the staff team member linked to the current user, if any.',
      responses: [
        { status: 200, description: 'Team member profile', schema: selfMemberResponseSchema },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Forbidden', schema: z.object({ error: z.string() }) },
        { status: 422, description: 'Invalid organization selection', schema: z.object({ error: z.string(), code: z.string().optional() }) },
      ],
    },
    POST: {
      summary: 'Create current user team member profile',
      description: 'Creates a team member profile for the signed-in user.',
      requestBody: {
        contentType: 'application/json',
        schema: staffTeamMemberSelfCreateSchema,
      },
      responses: [
        { status: 201, description: 'Team member created', schema: z.object({ id: z.string().uuid().nullable() }) },
        { status: 400, description: 'Invalid payload', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Forbidden', schema: z.object({ error: z.string() }) },
        { status: 409, description: 'Already exists', schema: z.object({ error: z.string() }) },
        { status: 422, description: 'Invalid organization selection', schema: z.object({ error: z.string(), code: z.string().optional() }) },
      ],
    },
  },
}

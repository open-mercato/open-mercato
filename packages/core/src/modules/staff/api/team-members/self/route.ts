import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveStaffRouteContext, type StaffRouteContext } from '../../../lib/hrRoute'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { parseScopedCommandInput } from '@open-mercato/shared/lib/api/scoped'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { StaffTeamMember } from '../../../data/entities'
import {
  staffTeamMemberSelfCreateSchema,
  type StaffTeamMemberSelfCreateInput,
  type StaffTeamMemberCreateCommandInput,
} from '../../../data/validators'
import {
  runStaffMutationGuardAfterSuccess,
  runStaffMutationGuards,
} from '../../guards'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

const logger = createLogger('staff')

export const metadata = {
  GET: { requireAuth: true },
  POST: { requireAuth: true },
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

export async function GET(req: Request, context?: StaffRouteContext) {
  const container = await createRequestContainer()
  try {
    const { ctx } = await resolveStaffRouteContext(req, container, context, 'self')
    const auth = ctx.auth
    const organizationScope = ctx.organizationScope
    const tenantId = organizationScope?.tenantId
    if (!auth?.sub || !tenantId) return NextResponse.json({ member: null })
    const allowedIds = organizationScope.allowedIds === null
      ? null
      : organizationScope.allowedIds ?? ctx.organizationIds ?? []
    const selectedId = ctx.selectedOrganizationId
    const preferredId = selectedId && (allowedIds === null || allowedIds.includes(selectedId)) ? selectedId : null
    const remainingIds = allowedIds?.filter((id) => id !== preferredId) ?? null
    const em = ctx.container.resolve<EntityManager>('em')
    const memberFilter = { userId: auth.sub, tenantId, deletedAt: null }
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
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    reportTelemetryError(err, { module: 'staff', code: 'staff.self_profile_load_failed' })
    logger.error('staff.teamMembers.self.load failed', { err })
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('staff.teamMembers.form.errors.load', 'Failed to load team member.') }, { status: 500 })
  } finally {
    await container.dispose()
  }
}

export async function POST(req: Request, context?: StaffRouteContext) {
  const container = await createRequestContainer()
  try {
    const { ctx, translate } = await resolveStaffRouteContext(req, container, context, 'self')
    const auth = ctx.auth
    if (!auth?.sub) throw new CrudHttpError(401, { error: translate('staff.errors.unauthorized', 'Unauthorized') })
    const body = await readJsonSafe<Record<string, unknown>>(req, {})
    const parsed = parseScopedCommandInput(staffTeamMemberSelfCreateSchema, {
      ...body,
      tenantId: ctx.auth?.tenantId,
      organizationId: ctx.selectedOrganizationId,
    }, ctx, translate)
    const em = ctx.container.resolve<EntityManager>('em')
    const existing = await findOneWithDecryption(
      em,
      StaffTeamMember,
      { userId: auth.sub, tenantId: auth.tenantId, organizationId: ctx.selectedOrganizationId, deletedAt: null },
      undefined,
      { tenantId: auth.tenantId ?? null, organizationId: ctx.selectedOrganizationId ?? null },
    )
    if (existing) {
      throw new CrudHttpError(409, { error: translate('staff.teamMembers.self.exists', 'Team member profile already exists.') })
    }

    const tenantId = auth.tenantId ?? ''
    const organizationId = ctx.selectedOrganizationId ?? null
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
    const selfInput: StaffTeamMemberCreateCommandInput = {
      ...parsed,
      selfServiceProfile: true,
      userId: auth.sub,
      teamId: null,
      roleIds: [],
      tags: [],
      availabilityRuleSetId: null,
      isActive: true,
    }
    const { result, logEntry } = await commandBus.execute<StaffTeamMemberCreateCommandInput, { memberId: string }>(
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
      return NextResponse.json(err.body, { status: err.status })
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    const { translate } = await resolveTranslations()
    if (err instanceof z.ZodError) return NextResponse.json({ error: translate('errors.invalid_input', 'Invalid input') }, { status: 400 })
    reportTelemetryError(err, { module: 'staff', code: 'staff.self_write_failed' })
    logger.error('staff.teamMembers.self.create failed', { err })
    return NextResponse.json({ error: translate('staff.teamMembers.form.errors.create', 'Failed to create team member.') }, { status: 500 })
  } finally {
    await container.dispose()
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
      ],
    },
    POST: {
      summary: 'Create current user team member profile',
      description: 'Creates a team member profile for the signed-in user.',
      requestBody: {
        contentType: 'application/json',
        schema: staffTeamMemberSelfCreateSchema.omit({ tenantId: true, organizationId: true }),
      },
      responses: [
        { status: 201, description: 'Team member created', schema: z.object({ id: z.string().uuid().nullable() }) },
        { status: 400, description: 'Invalid payload', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 409, description: 'Already exists', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}

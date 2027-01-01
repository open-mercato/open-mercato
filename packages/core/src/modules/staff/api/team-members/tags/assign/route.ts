import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveStaffRouteContext, type StaffRouteContext } from '../../../../lib/hrRoute'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { parseScopedCommandInput } from '@open-mercato/shared/lib/api/scoped'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  staffTeamMemberTagAssignmentSchema,
  type StaffTeamMemberTagAssignmentInput,
} from '../../../../data/validators'
import {
  runStaffMutationGuardAfterSuccess,
  runStaffMutationGuards,
} from '../../../guards'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

const logger = createLogger('staff')

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['staff.manage_team'] },
}

export async function POST(req: Request, context?: StaffRouteContext) {
  const container = await createRequestContainer()
  try {
    const { ctx, translate } = await resolveStaffRouteContext(req, container, context, 'tags')
    const body = await readJsonSafe<Record<string, unknown>>(req, {})
    const input = parseScopedCommandInput(staffTeamMemberTagAssignmentSchema, {
      ...body,
      tenantId: ctx.auth?.tenantId,
      organizationId: ctx.selectedOrganizationId,
    }, ctx, translate)

    const auth = ctx.auth
    const tenantId = auth?.tenantId ?? ''
    const organizationId = ctx.selectedOrganizationId ?? null
    const guardResult = await runStaffMutationGuards(
      ctx.container,
      {
        tenantId,
        organizationId,
        userId: auth?.sub ?? '',
        resourceKind: 'staff.team_member',
        resourceId: input.memberId,
        operation: 'create',
        requestMethod: req.method,
        requestHeaders: req.headers,
        mutationPayload: input,
      },
    )
    if (!guardResult.ok) {
      return NextResponse.json(
        guardResult.errorBody ?? { error: 'Operation blocked by guard' },
        { status: guardResult.errorStatus ?? 422 },
      )
    }

    const commandBus = (ctx.container.resolve('commandBus') as CommandBus)
    const { result, logEntry } = await commandBus.execute<StaffTeamMemberTagAssignmentInput, { memberId: string }>(
      'staff.team-members.tags.assign',
      { input, ctx },
    )

    if (guardResult.afterSuccessCallbacks.length) {
      await runStaffMutationGuardAfterSuccess(guardResult.afterSuccessCallbacks, {
        tenantId,
        organizationId,
        userId: auth?.sub ?? '',
        resourceKind: 'staff.team_member',
        resourceId: result?.memberId ?? input.memberId,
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
          resourceKind: logEntry.resourceKind ?? 'staff.teamMemberTagAssignment',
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
    reportTelemetryError(err, { module: 'staff', code: 'staff.tags_write_failed' })
    logger.error('staff.teamMembers.tags.assign failed', { err })
    return NextResponse.json({ error: translate('staff.teamMembers.tags.updateError', 'Failed to update tags.') }, { status: 500 })
  } finally {
    await container.dispose()
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Staff',
  summary: 'Assign team member tag',
  methods: {
    POST: {
      summary: 'Assign team member tag',
      description: 'Assigns a tag to a staff team member.',
      requestBody: {
        contentType: 'application/json',
        schema: staffTeamMemberTagAssignmentSchema.omit({ organizationId: true, tenantId: true }),
      },
      responses: [
        { status: 201, description: 'Tag assignment created', schema: z.object({ id: z.string().uuid().nullable() }) },
        { status: 400, description: 'Invalid payload', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Forbidden', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}

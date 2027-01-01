import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  assertExplicitBodyScopeMatches,
  resolveAuthorizedSingleOrgScope,
} from '../../../lib/authorizedOrgScope'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import type { CommandRuntimeContext, CommandBus } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { parseScopedCommandInput } from '@open-mercato/shared/lib/api/scoped'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { staffLeaveRequestDecisionSchema, type StaffLeaveRequestDecisionInput } from '../../../data/validators'
import {
  runStaffMutationGuardAfterSuccess,
  runStaffMutationGuards,
} from '../../guards'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

const logger = createLogger('staff')

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['staff.leave_requests.manage'] },
}

async function buildContext(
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

export async function POST(req: Request) {
  try {
    const { ctx, translate, resolvedScope } = await buildContext(req)
    const rawBody = await req.json().catch(() => ({}))
    const body = assertExplicitBodyScopeMatches(rawBody, resolvedScope, translate)
    const { decidedByUserId: _ignoredDecidedByUserId, ...sanitizedInput } = parseScopedCommandInput(
      staffLeaveRequestDecisionSchema,
      body,
      ctx,
      translate,
    )
    const input: StaffLeaveRequestDecisionInput = sanitizedInput

    const auth = ctx.auth
    const tenantId = resolvedScope.tenantId
    const organizationId = resolvedScope.organizationId
    const guardResult = await runStaffMutationGuards(
      ctx.container,
      {
        tenantId,
        organizationId,
        userId: auth?.sub ?? '',
        resourceKind: 'staff.leave_request',
        resourceId: input.id,
        operation: 'update',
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
    const { result, logEntry } = await commandBus.execute<StaffLeaveRequestDecisionInput, { requestId: string }>(
      'staff.leave-requests.accept',
      { input, ctx },
    )

    if (guardResult.afterSuccessCallbacks.length) {
      await runStaffMutationGuardAfterSuccess(guardResult.afterSuccessCallbacks, {
        tenantId,
        organizationId,
        userId: auth?.sub ?? '',
        resourceKind: 'staff.leave_request',
        resourceId: result?.requestId ?? input.id,
        operation: 'update',
        requestMethod: req.method,
        requestHeaders: req.headers,
      })
    }

    const response = NextResponse.json({ ok: true, id: result?.requestId ?? null }, { status: 200 })
    if (logEntry?.undoToken && logEntry?.id && logEntry?.commandId) {
      response.headers.set(
        'x-om-operation',
        serializeOperationMetadata({
          id: logEntry.id,
          undoToken: logEntry.undoToken,
          commandId: logEntry.commandId,
          actionLabel: logEntry.actionLabel ?? null,
          resourceKind: logEntry.resourceKind ?? 'staff.leave_request',
          resourceId: logEntry.resourceId ?? result?.requestId ?? null,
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
    logger.error('staff.leave-requests.accept failed', { err })
    return NextResponse.json({ error: translate('staff.leaveRequests.errors.accept', 'Failed to approve leave request.') }, { status: 400 })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Staff',
  summary: 'Approve leave request',
  methods: {
    POST: {
      summary: 'Approve leave request',
      description: 'Approves a leave request and adds unavailability rules for the staff member.',
      requestBody: {
        contentType: 'application/json',
        schema: staffLeaveRequestDecisionSchema,
      },
      responses: [
        { status: 200, description: 'Leave request approved', schema: z.object({ ok: z.literal(true), id: z.string().uuid().nullable() }) },
        { status: 400, description: 'Invalid payload', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Forbidden', schema: z.object({ error: z.string() }) },
        { status: 422, description: 'Invalid organization selection', schema: z.object({ error: z.string(), code: z.string().optional() }) },
      ],
    },
  },
}

import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import {
  myProjectVisibilityCommandId,
  requireMyGridMembership,
  type MyProjectVisibilityInput,
  type MyProjectVisibilityResult,
} from '../../../../commands/timesheets-my-project'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveTimesheetOrganizationId } from '../../../../lib/time-tracking/organizationScope'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { staffMyProjectVisibilityUpdateSchema } from '../../../../data/validators'
import {
  STAFF_TIME_TRACKING_RESOURCE_KINDS,
  runStaffMutationGuardAfterSuccess,
  runStaffMutationGuards,
} from '../../../guards'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { runTimesheetInterceptors } from '../../_shared/withTimesheetInterceptors'

const logger = createLogger('staff')

export const metadata = {
  PATCH: { requireAuth: true, requireFeatures: ['staff.timesheets.manage_own'] },
}

function extractProjectIdFromUrl(req: Request): string | null {
  try {
    const url = new URL(req.url)
    const match = url.pathname.match(/\/my-projects\/([^/]+)(?:\/|$)/)
    return match?.[1] ?? null
  } catch {
    return null
  }
}

/**
 * PATCH /api/staff/timesheets/my-projects/{projectId}
 *
 * Self-service endpoint for the authenticated user to toggle visibility of a
 * time project on their own My Timesheets grid. Does not require the admin-only
 * `staff.timesheets.projects.manage` feature — only `staff.timesheets.manage_own`.
 *
 * Added 2026-04-13 to close a gap in the original UX enhancements spec:
 * "+ Add row" and the new X remove button need to persist per-user grid membership.
 */
export async function PATCH(req: Request) {
  try {
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(req)
    const { translate } = await resolveTranslations()
    if (!auth) {
      throw new CrudHttpError(401, { error: translate('staff.errors.unauthorized', 'Unauthorized') })
    }

    const projectId = extractProjectIdFromUrl(req)
    if (!projectId || !z.string().uuid().safeParse(projectId).success) {
      throw new CrudHttpError(400, {
        error: translate('staff.timesheets.errors.invalidProjectId', 'Invalid project id.'),
      })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const tenantId = scope?.tenantId ?? auth.tenantId ?? null
    const organizationId = resolveTimesheetOrganizationId(scope, auth) ?? null
    if (!tenantId || !organizationId) {
      throw new CrudHttpError(400, {
        error: translate('staff.errors.missingScope', 'Missing tenant or organization scope.'),
      })
    }

    const interceptors = await runTimesheetInterceptors({
      request: req,
      method: 'PATCH',
      scope: { container, userId: auth.sub, tenantId, organizationId },
      body: await readJsonSafe<Record<string, unknown>>(req, {}),
    })
    if (!interceptors.ok) return interceptors.response
    const { session } = interceptors

    const parsed = staffMyProjectVisibilityUpdateSchema.safeParse(session.body)
    if (!parsed.success) {
      throw new CrudHttpError(400, {
        error: translate('staff.timesheets.errors.invalidBody', 'Invalid request body.'),
        details: parsed.error.flatten(),
      })
    }

    const em = (container.resolve('em') as EntityManager).fork()
    const ctx: CommandRuntimeContext = {
      container, auth, organizationScope: scope, selectedOrganizationId: organizationId,
      organizationIds: scope?.filterIds ?? null, request: req,
    }
    const membership = await requireMyGridMembership(em, ctx, projectId)
    const guardResult = await runStaffMutationGuards(
      container,
      {
        tenantId,
        organizationId,
        userId: auth.sub ?? '',
        resourceKind: STAFF_TIME_TRACKING_RESOURCE_KINDS.timeProjectMember,
        resourceId: membership.id,
        operation: 'update',
        requestMethod: req.method,
        requestHeaders: req.headers,
        mutationPayload: parsed.data,
      },
      [], scope,
    )
    if (!guardResult.ok) {
      return NextResponse.json(
        guardResult.errorBody ?? { error: 'Operation blocked by guard' },
        { status: guardResult.errorStatus ?? 422 },
      )
    }

    const guarded = staffMyProjectVisibilityUpdateSchema.safeParse(guardResult.modifiedPayload ?? parsed.data)
    if (!guarded.success) {
      throw new CrudHttpError(400, { error: translate('staff.timesheets.errors.invalidBody', 'Invalid request body.') })
    }
    const commandBus = container.resolve('commandBus') as CommandBus
    const { result, logEntry } = await commandBus.execute<MyProjectVisibilityInput, MyProjectVisibilityResult>(
      myProjectVisibilityCommandId,
      { input: { projectId, membershipId: membership.id, showInGrid: guarded.data.showInGrid }, ctx },
    )

    if (guardResult.afterSuccessCallbacks.length) {
      await runStaffMutationGuardAfterSuccess(guardResult.afterSuccessCallbacks, {
        tenantId,
        organizationId,
        userId: auth.sub ?? '',
        resourceKind: STAFF_TIME_TRACKING_RESOURCE_KINDS.timeProjectMember,
        resourceId: membership.id,
        operation: 'update',
        requestMethod: req.method,
        requestHeaders: req.headers,
      })
    }

    const response = await session.respond(200, { ok: true, showInGrid: result.showInGrid })
    if (response.ok && logEntry?.undoToken && logEntry.id && logEntry.commandId) {
      response.headers.set('x-om-operation', serializeOperationMetadata({
        id: logEntry.id,
        undoToken: logEntry.undoToken,
        commandId: logEntry.commandId,
        actionLabel: logEntry.actionLabel ?? null,
        resourceKind: STAFF_TIME_TRACKING_RESOURCE_KINDS.timeProjectMember,
        resourceId: membership.id,
        executedAt: logEntry.createdAt instanceof Date ? logEntry.createdAt.toISOString() : undefined,
      }))
    }
    return response
  } catch (err) {
    if (err instanceof CrudHttpError) {
      return NextResponse.json(err.body, { status: err.status })
    }
    const rejection = getCommandInterceptorHttpRejection(err)
    if (rejection) return NextResponse.json(rejection.body, { status: rejection.status })
    logger.error('staff.timesheets.my-projects.patch failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'staff', code: 'staff.my_projects_patch_failed' })
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('staff.timesheets.errors.updateMyProject', 'Failed to update project visibility.') },
      { status: 400 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Staff',
  summary: 'My project grid visibility',
  methods: {
    PATCH: {
      summary: 'Toggle grid visibility for one of the caller\'s assigned time projects',
      description:
        'Self-service endpoint. Only the authenticated user can toggle `show_in_grid` on their own active membership for the given project. Does not require the admin-only `staff.timesheets.projects.manage` feature.',
      requestBody: {
        contentType: 'application/json',
        schema: staffMyProjectVisibilityUpdateSchema,
      },
      responses: [
        {
          status: 200,
          description: 'Visibility updated',
          schema: z.object({ ok: z.boolean(), showInGrid: z.boolean() }),
        },
        { status: 400, description: 'Invalid input', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'No staff member linked', schema: z.object({ error: z.string() }) },
        { status: 404, description: 'Project membership not found', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}

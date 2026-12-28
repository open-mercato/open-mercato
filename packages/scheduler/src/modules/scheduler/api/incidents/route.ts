import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { type AuthContext, getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { checkLiveInstallationSuperAdmin } from '@open-mercato/shared/lib/auth/installationSuperAdmin'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { assertOptimisticLock, readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { occurrenceIncidentListSchema, occurrenceIncidentResolutionSchema } from '../../data/validators.js'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { resolveScheduleRequestScope } from '../../lib/scheduleAccess.js'
import { findVisibleOccurrence, listOccurrenceIncidents } from '../../lib/occurrenceIncidents.js'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['scheduler.jobs.view'] },
  PUT: { requireAuth: true, requireFeatures: ['scheduler.jobs.manage'] },
}

async function authorize(req: NextRequest, context?: { auth?: AuthContext }) {
  const { translate } = await resolveTranslations()
  const auth = context?.auth === undefined ? await getAuthFromRequest(req) : context.auth
  if (!auth?.sub) {
    return { response: NextResponse.json({ error: translate('scheduler.error.unauthorized') }, { status: 401 }) }
  }
  const container = await createRequestContainer()
  if (!auth.tenantId || !await checkLiveInstallationSuperAdmin(container, auth)) {
    return { response: NextResponse.json({ error: translate('scheduler.error.access_denied') }, { status: 403 }) }
  }
  try {
    const resolved = await resolveScheduleRequestScope({ container, auth, request: req })
    const tenantId = resolved.auth.tenantId
    if (!tenantId) {
      return { response: NextResponse.json({ error: translate('scheduler.error.access_denied') }, { status: 403 }) }
    }
    const scope = { tenantId, organizationId: resolved.selectedOrganizationId, organizationIds: resolved.organizationIds }
    return { ...resolved, container, scope, translate, em: container.resolve<EntityManager>('em') }
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { module: 'scheduler', code: 'scheduler.incident_scope_resolution_failed' })
    return { response: NextResponse.json({ error: translate('scheduler.incidents.load_failed') }, { status: 500 }) }
  }
}

export async function GET(req: NextRequest, context?: { auth?: AuthContext }) {
  const access = await authorize(req, context)
  if (access.response) return access.response
  const query = occurrenceIncidentListSchema.safeParse(Object.fromEntries(req.nextUrl.searchParams))
  if (!query.success) return NextResponse.json({ error: access.translate('scheduler.incidents.invalid_request') }, { status: 400 })
  try {
    const incidents = await listOccurrenceIncidents(access.em, access.scope, query.data.page, query.data.pageSize)
    return NextResponse.json(incidents, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { module: 'scheduler', code: 'scheduler.incident_read_failed' })
    return NextResponse.json({ error: access.translate('scheduler.incidents.load_failed') }, { status: 500 })
  }
}

export async function PUT(req: NextRequest, context?: { auth?: AuthContext }) {
  const access = await authorize(req, context)
  if (access.response) return access.response
  const { auth, container, em, scope, translate } = access
  const notFound = () => NextResponse.json({ error: translate('scheduler.incidents.not_found') }, { status: 404 })
  const badRequest = () => NextResponse.json({ error: translate('scheduler.incidents.invalid_request') }, { status: 400 })

  try {
    const input = occurrenceIncidentResolutionSchema.safeParse(await readJsonSafe(req, null))
    if (!input.success) return badRequest()
    const occurrence = await findVisibleOccurrence(em, scope, input.data.id)
    if (!occurrence) return notFound()
    assertOptimisticLock({
      resourceKind: 'scheduler.scheduled_job_occurrence',
      resourceId: occurrence.id,
      expected: readOptimisticLockExpected(req),
      current: occurrence.updatedAt,
    })
    if (occurrence.resolvedAt) return NextResponse.json({ ok: true, changed: false })
    if (occurrence.executionState !== 'attention_required') return notFound()

    const guard = await runRouteMutationGuards({
      container,
      req,
      auth: { userId: auth.sub, tenantId: scope.tenantId, organizationId: scope.organizationId },
      input: {
        resourceKind: 'scheduler.scheduled_job_occurrence',
        resourceId: occurrence.id,
        operation: 'update',
        mutationPayload: input.data,
      },
    })
    if (!guard.ok) return guard.response
    const validated = occurrenceIncidentResolutionSchema.safeParse({ ...input.data, ...guard.modifiedPayload, id: occurrence.id })
    if (!validated.success) return badRequest()
    const { result: changed } = await container.resolve<CommandBus>('commandBus').execute<typeof validated.data, boolean>(
      'scheduler.incidents.resolve', {
        input: validated.data,
        ctx: {
          container, auth, request: req, organizationScope: access.organizationScope,
          selectedOrganizationId: access.selectedOrganizationId, organizationIds: access.organizationIds,
        },
      },
    )
    if (changed) await guard.runAfterSuccess(occurrence.id)
    return NextResponse.json({ ok: true, changed })
  } catch (error) {
    if (isCrudHttpError(error) && error.status === 409) return NextResponse.json(error.body, { status: 409 })
    getTelemetryRuntime()?.reportError(error, { module: 'scheduler', code: 'scheduler.incident_resolution_failed' })
    return NextResponse.json({ error: translate('scheduler.incidents.resolve_failed') }, { status: 500 })
  }
}

const incidentSchema = z.object({
  id: z.guid(),
  scheduleId: z.guid(),
  queueJobId: z.string(),
  updatedAt: z.string().datetime(),
  scheduledAt: z.string().datetime(),
  deliveryState: z.enum(['pending', 'accepted', 'superseded', 'failed']),
  reason: z.string().nullable(),
  attempts: z.number().int().min(0),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Scheduler',
  summary: 'Inspect and resolve occurrences needing attention',
  methods: {
    GET: {
      query: occurrenceIncidentListSchema,
      responses: [{
        status: 200,
        description: 'Unresolved scheduler incidents visible in the current scope',
        schema: z.object({ items: z.array(incidentSchema), total: z.number().int().min(0) }),
      }],
    },
    PUT: {
      requestBody: { contentType: 'application/json', schema: occurrenceIncidentResolutionSchema },
      responses: [{
        status: 200,
        description: 'Resolution recorded, or the incident was already closed',
        schema: z.object({ ok: z.literal(true), changed: z.boolean() }),
      }],
    },
  },
}

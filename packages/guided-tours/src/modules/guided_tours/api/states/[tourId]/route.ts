import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createGenericOptimisticLockReader } from '@open-mercato/shared/lib/crud/optimistic-lock'
import { registerOptimisticLockReaderIfAbsent } from '@open-mercato/shared/lib/crud/optimistic-lock-store'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { GuidedTourState } from '../../../data/entities'
import {
  saveTourStateInputSchema,
  saveTourStateResponseSchema,
  type SaveTourStateInput,
  type SaveTourStateResponse,
  type TourStateResponse,
} from '../../../data/validators'
import { findGuidedTourDefinition, NO_STORE_HEADERS, resolveStandaloneRouteContext } from '../../../lib/route-context'
import { userHasFeatures } from '../../../lib/standalone-access'
import { SAVE_TOUR_STATE_COMMAND_ID, TOUR_STATE_RESOURCE_KIND } from '../../../lib/tour-state'

const logger = createLogger('guided_tours').child({ component: 'states-api' })

registerOptimisticLockReaderIfAbsent({
  [TOUR_STATE_RESOURCE_KIND]: createGenericOptimisticLockReader({ entity: GuidedTourState }),
})

export const metadata = {
  PUT: { requireAuth: true, requireFeatures: ['guided_tours.view'] },
}

type RouteContext = { params?: Promise<{ tourId?: string }> | { tourId?: string } }

function json(body: unknown, status: number): Response {
  return NextResponse.json(body, { status, headers: NO_STORE_HEADERS })
}

type TourDefinition = NonNullable<Awaited<ReturnType<typeof findGuidedTourDefinition>>>

function validateAgainstTour(input: SaveTourStateInput, tour: TourDefinition): Response | null {
  if (input.tourVersion !== tour.version) return json({ error: 'Unknown tour version' }, 422)
  if (input.stepKey !== undefined && !tour.steps.some((step) => step.key === input.stepKey)) {
    return json({ error: 'Unknown tour step' }, 422)
  }
  return null
}

async function readBody(req: Request): Promise<{ ok: true; value: unknown } | { ok: false }> {
  const text = await req.text()
  if (text.trim().length === 0) return { ok: true, value: {} }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

export async function PUT(req: Request, routeContext: RouteContext) {
  const resolution = await resolveStandaloneRouteContext(req)
  if (!resolution.ok) return resolution.response
  const { container, userId, tenantId, organizationId, commandCtx } = resolution.context

  const params = (await routeContext?.params) ?? {}
  let tourId = ''
  if (typeof params.tourId === 'string') {
    try {
      tourId = decodeURIComponent(params.tourId)
    } catch {
      return json({ error: 'Invalid tour id' }, 422)
    }
  }
  const raw = await readBody(req)
  if (!raw.ok) return json({ error: 'Invalid JSON body' }, 400)
  const parsed = saveTourStateInputSchema.safeParse(raw.value)
  if (!parsed.success) return json({ error: 'Invalid input', details: parsed.error.issues }, 422)
  let input: SaveTourStateInput = parsed.data

  const tour = await findGuidedTourDefinition(tourId)
  if (!tour) return json({ error: 'Unknown tour' }, 422)
  if (!(await userHasFeatures(container, userId, tour.requiredFeatures, { tenantId, organizationId }))) {
    return json({ error: 'Forbidden' }, 403)
  }
  const invalid = validateAgainstTour(input, tour)
  if (invalid) return invalid

  const em = container.resolve('em') as EntityManager
  const existing = await findOneWithDecryption(
    em,
    GuidedTourState,
    { tenantId, organizationId, userId, tourId, deletedAt: null },
    { fields: ['id'] },
    { tenantId, organizationId },
  )

  try {
    const guard = await runRouteMutationGuards({
      container,
      req,
      auth: { userId, tenantId, organizationId },
      input: {
        resourceKind: TOUR_STATE_RESOURCE_KIND,
        resourceId: existing?.id ?? null,
        operation: existing ? 'update' : 'create',
        mutationPayload: { tourId, ...input },
      },
      legacyOperation: existing ? 'update' : 'create',
    })
    if (!guard.ok) return guard.response
    if (guard.modifiedPayload) {
      const reparsed = saveTourStateInputSchema.safeParse({ ...input, ...guard.modifiedPayload })
      if (!reparsed.success) return json({ error: 'Invalid input', details: reparsed.error.issues }, 422)
      input = reparsed.data
      const invalidModified = validateAgainstTour(input, tour)
      if (invalidModified) return invalidModified
    }

    const commandBus = container.resolve('commandBus') as CommandBus
    const { result } = await commandBus.execute<SaveTourStateInput & { tourId: string }, { stateId: string; state: TourStateResponse }>(
      SAVE_TOUR_STATE_COMMAND_ID,
      { input: { ...input, tourId }, ctx: commandCtx },
    )
    await guard.runAfterSuccess(result.stateId)
    const body: SaveTourStateResponse = { state: result.state }
    return json(body, 200)
  } catch (error) {
    if (isCrudHttpError(error)) return json(error.body, error.status)
    const interceptorRejection = getCommandInterceptorHttpRejection(error)
    if (interceptorRejection) return json(interceptorRejection.body, interceptorRejection.status)
    logger.error('Failed to save guided tour state', { tourId, err: error })
    getTelemetryRuntime()?.reportError(error, {
      module: 'guided_tours',
      code: 'guided_tours.tour_state_save_failed',
    })
    return json({ error: 'Internal server error' }, 500)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Guided Tours',
  summary: 'Guided tour progress',
  methods: {
    PUT: {
      summary: 'Save the current user\'s progress for a guided tour',
      description:
        'Upserts the current user\'s state for the tour. The user is always taken from the session. Send the x-om-ext-optimistic-lock-expected-updated-at header with the last known updatedAt to detect concurrent edits; omit it on the first save.',
      requestBody: { contentType: 'application/json', schema: saveTourStateInputSchema },
      responses: [{ status: 200, description: 'Saved tour state', schema: saveTourStateResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid JSON body' },
        { status: 401, description: 'Unauthorized' },
        { status: 403, description: 'Forbidden' },
        { status: 404, description: 'Standalone guided tours are not enabled' },
        { status: 409, description: 'The state was changed by another session' },
        { status: 422, description: 'Unknown or malformed tour id, tour version or step, or invalid input' },
      ],
    },
  },
}

import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { ResolvedGuidedTourDefinition } from '@open-mercato/shared/lib/guided-tours/tour-definition'
import { GuidedTourState } from '../../data/entities'
import {
  guidedTourListResponseSchema,
  type GuidedTourListItem,
  type GuidedTourListResponse,
  type GuidedTourStepResponse,
} from '../../data/validators'
import { toTourStateResponse } from '../../lib/tour-state'
import { listGuidedTourDefinitions, NO_STORE_HEADERS, resolveStandaloneRouteContext } from '../../lib/route-context'
import { userHasFeatures } from '../../lib/standalone-access'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['guided_tours.view'] },
}

function toStepResponse(step: ResolvedGuidedTourDefinition['steps'][number]): GuidedTourStepResponse {
  return {
    key: step.key,
    anchor: step.anchor,
    ...(step.anchorParams ? { anchorParams: step.anchorParams } : {}),
    ...(step.route ? { route: step.route } : {}),
    titleKey: step.titleKey,
    ...(step.bodyKey ? { bodyKey: step.bodyKey } : {}),
    ...(step.placement ? { placement: step.placement } : {}),
    advanceOn: step.advanceOn,
  }
}

export async function GET(req: Request) {
  const resolution = await resolveStandaloneRouteContext(req)
  if (!resolution.ok) return resolution.response
  const { container, userId, tenantId, organizationId } = resolution.context
  const scope = { tenantId, organizationId }

  const definitions = await listGuidedTourDefinitions()
  const eligible: ResolvedGuidedTourDefinition[] = []
  for (const tour of definitions) {
    if (await userHasFeatures(container, userId, tour.requiredFeatures, scope)) eligible.push(tour)
  }

  const em = container.resolve('em') as EntityManager
  const rows = eligible.length
    ? await findWithDecryption(
        em,
        GuidedTourState,
        { tenantId, organizationId, userId, tourId: { $in: eligible.map((tour) => tour.id) }, deletedAt: null },
        undefined,
        scope,
      )
    : []
  const statesByTour = new Map(rows.map((row) => [row.tourId, row]))

  const items: GuidedTourListItem[] = eligible.map((tour) => {
    const row = statesByTour.get(tour.id)
    return {
      id: tour.id,
      version: tour.version,
      titleKey: tour.titleKey,
      autoStart: tour.autoStart,
      stepCount: tour.steps.length,
      steps: tour.steps.map(toStepResponse),
      state: row && row.tourVersion >= tour.version ? toTourStateResponse(row) : null,
    }
  })

  const body: GuidedTourListResponse = { items }
  return NextResponse.json(body, { headers: NO_STORE_HEADERS })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Guided Tours',
  summary: 'Standalone guided tours',
  methods: {
    GET: {
      summary: 'List guided tours available to the current user',
      description:
        'Returns the registered guided tours the current user may take, filtered by each tour\'s required features, with the user\'s own progress. A state saved for an older tour version is returned as null.',
      responses: [{ status: 200, description: 'Available guided tours', schema: guidedTourListResponseSchema }],
      errors: [
        { status: 401, description: 'Unauthorized' },
        { status: 403, description: 'Forbidden' },
        { status: 404, description: 'Standalone guided tours are not enabled' },
      ],
    },
  },
}

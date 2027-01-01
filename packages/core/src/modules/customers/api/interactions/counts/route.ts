import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { applyEmailVisibilityFilter } from '../../../lib/visibilityFilter'
import { listGrantsForViewer, listSharedChannelIds } from '../../../lib/conversationShares'
import { TERMINAL_INTERACTION_STATUS_LIST } from '../../../lib/interactionStatus'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { E } from '#generated/entities.ids.generated'

const logger = createLogger('customers')

const querySchema = z.object({
  entityId: z.string().uuid(),
  // `open` counts every non-terminal status (planned/in_progress/waiting + any custom status);
  // `planned` is kept as the BC alias for callers that used it to mean "open".
  status: z.enum(['done', 'planned', 'open']).optional(),
})

const responseSchema = z.object({
  ok: z.literal(true),
  result: z.object({
    call: z.number(),
    email: z.number(),
    meeting: z.number(),
    note: z.number(),
    task: z.number(),
    total: z.number(),
  }),
})

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.interactions.view'] },
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  methods: {
    GET: {
      summary: 'Get interaction counts by type',
      description: 'Returns per-type interaction counts scoped to an entity.',
      query: querySchema,
      responses: [
        {
          status: 400,
          description: 'Query parameters are missing or invalid',
          schema: z.object({ error: z.string(), details: z.array(z.unknown()) }),
        },
        {
          status: 200,
          description: 'Counts by interaction type',
          schema: responseSchema,
        },
      ],
    },
  },
}

export async function GET(req: Request) {
  const { translate } = await resolveTranslations()
  try {
    const queryUrl = new URL(req.url)
    const query = querySchema.parse(Object.fromEntries(queryUrl.searchParams))
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(req)

    if (!auth || !auth.tenantId) {
      throw new CrudHttpError(401, {
        error: translate('customers.errors.unauthorized', 'Unauthorized'),
      })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const { organizationIds: scopedOrganizationIds } = resolveOrganizationScopeFilter(scope, auth)
    const organizationIds = Array.isArray(scope?.filterIds)
      ? scope.filterIds
      : scopedOrganizationIds
    if (organizationIds?.length === 0) {
      return NextResponse.json({
        ok: true,
        result: { call: 0, email: 0, meeting: 0, note: 0, task: 0, total: 0 },
      })
    }
    const recordAccess = resolveRouteRecordReadGuard(container, { request: req, auth })
    if (!(await recordAccess.canRead(E.customers.customer_entity, query.entityId))) {
      return NextResponse.json({
        ok: true,
        result: { call: 0, email: 0, meeting: 0, note: 0, task: 0, total: 0 },
      })
    }
    const accessPredicate = await recordAccess.rowPredicate(E.customers.customer_interaction, 'customer_interactions')
    const em = (container.resolve('em') as EntityManager).fork()
    const kysely = em.getKysely<any>()

    let baseQuery = (kysely as any)
      .selectFrom('customer_interactions')
      .where('entity_id', '=', query.entityId)
      .where('tenant_id', '=', auth.tenantId)
      .where('deleted_at', 'is', null)

    if (accessPredicate) {
      baseQuery = baseQuery.where(accessPredicate)
    }

    if (organizationIds?.length === 1) {
      baseQuery = baseQuery.where('organization_id', '=', organizationIds[0])
    } else if (organizationIds && organizationIds.length > 1) {
      baseQuery = baseQuery.where('organization_id', 'in', organizationIds)
    }

    if (query.status === 'open' || query.status === 'planned') {
      baseQuery = baseQuery.where('status', 'not in', [...TERMINAL_INTERACTION_STATUS_LIST])
    } else if (query.status) {
      baseQuery = baseQuery.where('status', '=', query.status)
    }

    // Per-user email privacy: exclude other users' private emails from the
    // per-type counts so the `email` total matches the visibility-filtered list.
    // v1 strict owner-only — no admin bypass (the filter ignores caller features).
    const viewerUserId = auth.isApiKey ? null : auth.sub ?? null
    // Conversation shares must widen the counts too, or the `email` total would
    // disagree with the visibility-filtered list it labels.
    const emailShareScope = {
      tenantId: auth.tenantId as string,
      // Grants are org-scoped; with a multi-org scope fall back to tenant-wide
      // (the predicate still matches on person + owner, never on org alone).
      organizationId: organizationIds?.length === 1 ? organizationIds[0] : null,
    }
    const [emailShareGrants, emailSharedChannelIds] = await Promise.all([
      listGrantsForViewer(em, emailShareScope, viewerUserId),
      listSharedChannelIds(em, emailShareScope, viewerUserId),
    ])
    baseQuery = applyEmailVisibilityFilter(baseQuery, {
      currentUserId: viewerUserId,
      userFeatures: undefined,
      sharedConversations: emailShareGrants,
      sharedChannelIds: emailSharedChannelIds,
    })

    // Raw SELECT: reads only unencrypted columns (id, interaction_type); title/notes are excluded to avoid ciphertext leakage.
    const rows = await baseQuery
      .select(['interaction_type', sql<string>`count(*)`.as('count')])
      .groupBy('interaction_type')
      .execute() as Array<{ interaction_type: string; count: string | number }>

    const counts: Record<string, number> = { call: 0, email: 0, meeting: 0, note: 0, task: 0 }
    let total = 0
    for (const row of rows) {
      const count = typeof row.count === 'string' ? parseInt(row.count, 10) : row.count
      const type = row.interaction_type
      if (type in counts) {
        counts[type] = count
      }
      total += count
    }

    return NextResponse.json({ ok: true, result: { ...counts, total } })
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json({
        error: translate('customers.errors.validationFailed', 'Validation failed'),
        details: err.issues,
      }, { status: 400 })
    }
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    logger.error('GET failed', { component: 'interactions/counts', err })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

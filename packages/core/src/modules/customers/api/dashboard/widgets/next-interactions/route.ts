import { NextResponse } from 'next/server'
import { z } from 'zod'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { CustomerEntity } from '../../../../data/entities'
import type { FilterQuery } from '@mikro-orm/core'
import { resolveWidgetScope, type WidgetScopeContext } from '../utils'
import { createWidgetFeatureReadChecker } from '../readFeature'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { E } from '#generated/entities.ids.generated'

const logger = createLogger('customers')

const querySchema = z.object({
  limit: z.coerce.number().min(1).max(20).default(5),
  tenantId: z.string().uuid().optional(),
  organizationId: z.string().uuid().optional(),
  includePast: z.enum(['true', 'false']).optional(),
})

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['dashboards.view', 'customers.widgets.next-interactions'] },
}

type WidgetContext = WidgetScopeContext & {
  limit: number
  includePast: boolean
}

async function resolveContext(req: Request, translate: (key: string, fallback?: string) => string): Promise<WidgetContext> {
  const url = new URL(req.url)
  const rawQuery: Record<string, string> = {}
  for (const [key, value] of url.searchParams.entries()) {
    rawQuery[key] = value
  }
  const parsed = querySchema.safeParse(rawQuery)
  if (!parsed.success) {
    throw new CrudHttpError(400, { error: translate('customers.errors.invalid_query', 'Invalid query parameters') })
  }

  const { container, em, tenantId, organizationIds, auth } = await resolveWidgetScope(req, translate, {
    tenantId: parsed.data.tenantId ?? null,
    organizationId: parsed.data.organizationId ?? null,
  })

  return {
    container,
    em,
    tenantId,
    organizationIds,
    auth,
    limit: parsed.data.limit,
    includePast: parseBooleanToken(parsed.data.includePast) === true,
  }
}

export async function GET(req: Request) {
  const { translate } = await resolveTranslations()
  try {
    const { container, em, tenantId, organizationIds, auth, limit, includePast } = await resolveContext(req, translate)
    const recordAccess = resolveRouteRecordReadGuard(container, { request: req, auth })
    const canRead = createWidgetFeatureReadChecker(
      container?.resolve<RbacService>('rbacService'),
      auth?.sub,
      tenantId,
    )
    const organizationFilter =
      Array.isArray(organizationIds)
        ? organizationIds.length === 1
          ? organizationIds[0]
          : { $in: Array.from(new Set(organizationIds)) }
        : null

    const now = new Date()

    const filters: FilterQuery<CustomerEntity> = {
      tenantId,
      deletedAt: null,
      nextInteractionAt: includePast ? { $ne: null } : { $gte: now },
    }
    if (organizationFilter) filters.organizationId = organizationFilter

    const entities = await recordAccess.filterRows(
      E.customers.customer_entity,
      await em.find(CustomerEntity, filters, {
        limit,
        orderBy: { nextInteractionAt: 'asc' as const },
      }),
      (entity) => entity.id,
    )

    const items: Array<{
      id: string
      displayName: string | null
      kind: string | null
      organizationId: string | null
      nextInteractionAt: string | null
      nextInteractionName: string | null
      nextInteractionIcon: string | null
      nextInteractionColor: string | null
      ownerUserId: string | null
    }> = []
    for (const entity of entities) {
      // The interaction schedule is widget data, but the customer's name must stay
      // hidden when the caller cannot read that record's kind in its organization (#12658).
      const readable = await canRead(
        entity.kind === 'company' ? 'customers.companies.view' : 'customers.people.view',
        entity.organizationId ?? null,
      )
      items.push({
      id: entity.id,
      displayName: readable ? entity.displayName : null,
      kind: entity.kind,
      organizationId: entity.organizationId,
      nextInteractionAt: entity.nextInteractionAt ? entity.nextInteractionAt.toISOString() : null,
      nextInteractionName: entity.nextInteractionName ?? null,
      nextInteractionIcon: entity.nextInteractionIcon ?? null,
      nextInteractionColor: entity.nextInteractionColor ?? null,
      ownerUserId: entity.ownerUserId ?? null,
      })
    }
    const projected = await recordAccess.projectRows(E.customers.customer_entity, items)

    return NextResponse.json({ items: projected, now: now.toISOString() })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    logger.error('customers.widgets.nextInteractions failed', { err })
    return NextResponse.json(
      { error: translate('customers.widgets.nextInteractions.error', 'Failed to load upcoming interactions') },
      { status: 500 }
    )
  }
}

const nextInteractionItemSchema = z.object({
  id: z.string().uuid(),
  displayName: z.string().nullable().optional(),
  kind: z.string().nullable().optional(),
  organizationId: z.string().uuid().nullable().optional(),
  nextInteractionAt: z.string().nullable(),
  nextInteractionName: z.string().nullable().optional(),
  nextInteractionIcon: z.string().nullable().optional(),
  nextInteractionColor: z.string().nullable().optional(),
  ownerUserId: z.string().uuid().nullable().optional(),
})

const nextInteractionResponseSchema = z.object({
  items: z.array(nextInteractionItemSchema),
  now: z.string(),
})

const widgetErrorSchema = z.object({
  error: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  summary: 'Next interactions widget',
  methods: {
    GET: {
      summary: 'Fetch upcoming customer interactions',
      description: 'Lists upcoming (or optionally past) customer interaction reminders ordered by interaction date.',
      query: querySchema,
      responses: [
        { status: 200, description: 'Widget payload', schema: nextInteractionResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid query parameters', schema: widgetErrorSchema },
        { status: 401, description: 'Unauthorized', schema: widgetErrorSchema },
        { status: 403, description: 'Requested scope is not accessible', schema: widgetErrorSchema },
        { status: 500, description: 'Widget failed to load', schema: widgetErrorSchema },
      ],
    },
  },
}

import { NextResponse } from 'next/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { sql } from 'kysely'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { runWithCacheTenant } from '@open-mercato/cache'
import { InboxProposal } from '../../../data/entities'
import { ALL_CATEGORIES } from '../../../data/validators'
import { resolveRequestContext, UnauthorizedError } from '../../routeHelpers'
import {
  resolveCache,
  createCountsCacheKey,
  createCountsCacheTag,
  COUNTS_CACHE_TTL_MS,
} from '../../../lib/cache'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('inbox_ops').child({ component: 'proposals-counts' })

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['inbox_ops.proposals.view'] },
}

export async function GET(req: Request) {
  try {
    const ctx = await resolveRequestContext(req)
    const cache = resolveCache(ctx.container)
    const cacheKey = `${createCountsCacheKey(ctx.tenantId)}:${ctx.organizationId}`

    if (cache) {
      const cached = await runWithCacheTenant(ctx.tenantId, () => cache.get(cacheKey))
      if (cached) {
        return NextResponse.json(cached)
      }
    }

    const scope = {
      organizationId: ctx.organizationId,
      tenantId: ctx.tenantId,
      deletedAt: null,
      isActive: true,
    }

    // em.count() is safe here — filter fields (status, organizationId, tenantId,
    // deletedAt, isActive, category) are not encrypted, so decryption helpers are not needed.
    const [pending, partial, accepted, rejected] = await Promise.all([
      ctx.em.count(InboxProposal, { ...scope, status: 'pending' }),
      ctx.em.count(InboxProposal, { ...scope, status: 'partial' }),
      ctx.em.count(InboxProposal, { ...scope, status: 'accepted' }),
      ctx.em.count(InboxProposal, { ...scope, status: 'rejected' }),
    ])

    // Single GROUP BY query for category counts — O(1) queries
    const db = ctx.em.getKysely<{
      inbox_proposals: {
        organization_id: string
        tenant_id: string
        category: string | null
        is_active: boolean
        deleted_at: Date | null
      }
    }>()
    const categoryRows = await db
      .selectFrom('inbox_proposals')
      .select(['category', sql<string>`count(*)`.as('count')])
      .where('organization_id', '=', ctx.organizationId)
      .where('tenant_id', '=', ctx.tenantId)
      .where('is_active', '=', true)
      .where('deleted_at', 'is', null)
      .groupBy('category')
      .execute()

    const byCategory: Record<string, number> = {}
    for (const cat of ALL_CATEGORIES) {
      byCategory[cat] = 0
    }
    for (const row of categoryRows) {
      const cat = row.category as string | null
      if (cat && cat in byCategory) {
        byCategory[cat] = Number(row.count)
      }
    }

    const responseBody = { pending, partial, accepted, rejected, byCategory }

    if (cache) {
      const tag = createCountsCacheTag(ctx.tenantId)
      try {
        await runWithCacheTenant(ctx.tenantId, () =>
          cache.set(cacheKey, responseBody, { ttl: COUNTS_CACHE_TTL_MS, tags: [tag] }),
        )
      } catch (err) {
        logger.warn('Failed to set cache', { err })
      }
    }

    return NextResponse.json(responseBody)
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status, headers: err.headers })
    }
    logger.error('Failed to get counts', { err })
    return NextResponse.json({ error: 'Failed to get counts' }, { status: 500 })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'InboxOps',
  summary: 'Proposal counts',
  methods: {
    GET: {
      summary: 'Get proposal status and category counts',
      description: 'Returns counts by status and by category for tab badges and filter dropdowns',
      responses: [
        { status: 200, description: 'Status and category counts object' },
      ],
    },
  },
}

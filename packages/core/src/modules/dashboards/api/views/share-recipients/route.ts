import { resolveDashboardOrganization } from '../../../lib/layoutScope'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findAndCountWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findEntityIdsBySearchTokensCompat, type SearchTokenDatabase } from '@open-mercato/shared/lib/search/tokenLookup'
import { resolveSearchTokenKeyDepsFromContainer } from '@open-mercato/shared/lib/search/tokenKey'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { Role, User } from '@open-mercato/core/modules/auth/data/entities'
import { resolveUserDataSubject } from '@open-mercato/core/modules/auth/lib/userDataSubject'
import { dashboardsErrorSchema, dashboardsTag } from '../../openapi'

const SHARE_FEATURE = 'dashboards.views.share'
const PAGE_SIZE = 20
const MAX_IDS = 100

export const metadata = {
  GET: { requireAuth: true, requireFeatures: [SHARE_FEATURE] },
}

const querySchema = z.object({
  kind: z.enum(['user', 'role']),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  ids: z.array(z.string().uuid()).max(MAX_IDS).optional(),
})

const recipientSchema = z.object({ id: z.string().uuid(), label: z.string(), sublabel: z.string().nullable() })
const responseSchema = z.object({
  items: z.array(recipientSchema),
  total: z.number(),
  page: z.number(),
  pageSize: z.number(),
})

type Recipient = z.infer<typeof recipientSchema>

function byLabel(left: Recipient, right: Recipient): number {
  return left.label.localeCompare(right.label)
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()
  if (!auth) return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  const tenantId = auth.tenantId ?? null
  if (!tenantId) return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })

  const url = new URL(req.url)
  const rawIds = url.searchParams.get('ids')
  const parsed = querySchema.safeParse({
    kind: url.searchParams.get('kind') ?? undefined,
    q: url.searchParams.get('q') ?? undefined,
    page: url.searchParams.get('page') ?? undefined,
    ids: rawIds ? rawIds.split(',').map((id) => id.trim()).filter(Boolean) : undefined,
  })
  if (!parsed.success) {
    return NextResponse.json({ error: translate('api.errors.badRequest', 'Bad request'), issues: parsed.error.issues }, { status: 400 })
  }

  const container = await createRequestContainer()
  // Keep recipient lookups isolated from managed user records on this request.
  const em = (container.resolve('em') as EntityManager).fork({ clear: true, freshEventManager: true, useContext: true })
  const ownerUserId = await resolveUserDataSubject(em, auth)
  if (!ownerUserId) return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })

  const organizationId = await resolveDashboardOrganization(req, container, auth)
  if (organizationId instanceof Response) return organizationId
  const scope = { tenantId, organizationId }
  const { kind, q, page, ids } = parsed.data
  const search = q && q.length > 0 ? q : null
  const pattern = search ? `%${escapeLikePattern(search)}%` : null
  const paging = { limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }

  if (kind === 'role') {
    const where: FilterQuery<Role> = {
      tenantId,
      deletedAt: null,
      ...(ids ? { id: { $in: ids } } : {}),
      ...(pattern ? { name: { $ilike: pattern } } : {}),
    }
    const [roles, total] = await findAndCountWithDecryption(em, Role, where, { ...paging, orderBy: { name: 'asc' } }, scope)
    const items = roles.map((role): Recipient => ({ id: role.id, label: role.name, sublabel: null }))
    return NextResponse.json({ items, total, page, pageSize: PAGE_SIZE })
  }

  const tokenMatches = search
    ? await findEntityIdsBySearchTokensCompat({
        db: em.getKysely<SearchTokenDatabase>(),
        entityType: 'auth:user',
        query: search,
        scope,
        keyDeps: resolveSearchTokenKeyDepsFromContainer(container),
      })
    : null
  const where: FilterQuery<User> = {
    tenantId,
    deletedAt: null,
    id: ids ? { $in: ids, $ne: ownerUserId } : { $ne: ownerUserId },
    ...(organizationId ? { organizationId } : {}),
    ...(pattern
      ? { $or: [{ name: { $ilike: pattern } }, ...(tokenMatches && tokenMatches.length > 0 ? [{ id: { $in: tokenMatches } }] : [])] }
      : {}),
  }
  const [users, total] = await findAndCountWithDecryption(em, User, where, { ...paging, orderBy: { createdAt: 'asc' } }, scope)
  const items = users
    .map((user): Recipient => ({ id: user.id, label: user.name || user.email, sublabel: user.name ? user.email : null }))
    .sort(byLabel)
  return NextResponse.json({ items, total, page, pageSize: PAGE_SIZE })
}

const recipientsGetDoc: OpenApiMethodDoc = {
  summary: 'Look up people and roles a dashboard view can be shared with',
  description:
    'Pages through the people of the caller\'s organization or the roles of the tenant for the share dialog. Needs only `dashboards.views.share`, returns only an id and a label per recipient, searches with `q` and resolves already selected recipients with `ids`.',
  tags: [dashboardsTag],
  responses: [{ status: 200, description: 'One page of recipients.', schema: responseSchema }],
  errors: [
    { status: 400, description: 'Invalid query', schema: dashboardsErrorSchema },
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
    { status: 403, description: 'Missing dashboards.views.share or no user behind the API key', schema: dashboardsErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: dashboardsTag,
  summary: 'Dashboard view share recipients',
  methods: { GET: recipientsGetDoc },
}

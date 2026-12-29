import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isOrganizationReadAccessAllowed } from '@open-mercato/core/modules/directory/utils/organizationScopeGuard'
import {
  CustomerDeal,
  CustomerDealPersonLink,
  CustomerEntity,
  CustomerPersonProfile,
} from '../../../../data/entities'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { E } from '#generated/entities.ids.generated'

const logger = createLogger('customers')

const paramsSchema = z.object({
  id: z.string().uuid(),
})

const querySchema = z.object({
  page: z.coerce.number().min(1).default(1),
  pageSize: z.coerce.number().min(1).max(100).default(20),
  search: z.string().optional(),
  sort: z.enum(['label-asc', 'label-desc', 'name-asc', 'name-desc', 'recent']).default('label-asc'),
})

type DealLinkedEntitySort = 'label-asc' | 'label-desc' | 'recent'

function normalizeSort(sort: z.infer<typeof querySchema>['sort']): DealLinkedEntitySort {
  if (sort === 'name-asc') return 'label-asc'
  if (sort === 'name-desc') return 'label-desc'
  return sort
}

type DealPersonItem = {
  id: string
  label: string
  subtitle: string | null
  kind: 'person'
  linkedAt: string
  isPrimary: boolean
  // Added for the shared linked-people card, which renders the same shape the company
  // endpoint already returns. Purely additive: every key above keeps its meaning, so
  // `DealLinkedEntitiesTab` and any third-party consumer are unaffected.
  displayName: string
  primaryEmail: string | null
  primaryPhone: string | null
  status: string | null
  lifecycleStage: string | null
  jobTitle: string | null
  department: string | null
  createdAt: string
  organizationId: string
  temperature: string | null
  source: string | null
}

function matchesSearch(item: DealPersonItem, query: string): boolean {
  const normalized = query.trim().toLowerCase()
  if (!normalized.length) return true
  return [
    item.label,
    item.subtitle,
    item.primaryEmail,
    item.primaryPhone,
    item.jobTitle,
    item.department,
    item.status,
    item.lifecycleStage,
    item.source,
  ]
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .some((value) => value.toLowerCase().includes(normalized))
}

function sortItems(items: DealPersonItem[], sort: 'label-asc' | 'label-desc' | 'recent'): DealPersonItem[] {
  if (sort === 'recent') {
    return [...items].sort((left, right) => {
      const compare = new Date(right.linkedAt).getTime() - new Date(left.linkedAt).getTime()
      if (compare !== 0) return compare
      return left.label.localeCompare(right.label, undefined, { sensitivity: 'base' })
    })
  }
  return [...items].sort((left, right) => {
    const compare = left.label.localeCompare(right.label, undefined, { sensitivity: 'base' })
    return sort === 'label-asc' ? compare : -compare
  })
}

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.deals.view'] },
}

export async function GET(req: Request, ctx: { params?: { id?: string } }) {
  const { translate } = await resolveTranslations()
  try {
    const { id } = paramsSchema.parse({ id: ctx.params?.id })
    const auth = await getAuthFromRequest(req)
    if (!auth?.tenantId) throw new CrudHttpError(401, { error: 'Unauthorized' })

    const url = new URL(req.url)
    const query = querySchema.parse({
      page: url.searchParams.get('page') ?? undefined,
      pageSize: url.searchParams.get('pageSize') ?? undefined,
      search: url.searchParams.get('search') ?? undefined,
      sort: url.searchParams.get('sort') ?? undefined,
    })

    const container = await createRequestContainer()
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const em = (container.resolve('em') as EntityManager).fork()
    const decryptionScope = {
      tenantId: auth.tenantId,
      organizationId: resolveSingleOrganizationIdOrDeny(scope, auth) ?? null,
    }

    const deal = await findOneWithDecryption(
      em,
      CustomerDeal,
      { id, tenantId: auth.tenantId, deletedAt: null },
      {},
      decryptionScope,
    )
    if (!deal) {
      throw notFound(translate('customers.errors.deal_not_found', 'Deal not found'))
    }

    // Existence oracle (#5504): deny a cross-org read as not-found — identical to
    // the parent-not-found above — so it cannot reveal that a deal exists in an
    // organization the caller cannot see.
    if (!isOrganizationReadAccessAllowed({ scope, auth, organizationId: deal.organizationId })) {
      throw notFound(translate('customers.errors.deal_not_found', 'Deal not found'))
    }

    const recordAccess = resolveRouteRecordReadGuard(container, { request: req, auth })
    if (!(await recordAccess.canRead(E.customers.customer_deal, deal.id))) {
      throw notFound(translate('customers.errors.deal_not_found', 'Deal not found'))
    }

    const entityScope = { tenantId: deal.tenantId, organizationId: deal.organizationId }
    const rbac = container.resolve<RbacService>('rbacService')
    const canView = auth.sub && entityScope.organizationId && entityScope.tenantId &&
      await rbac.userHasAllFeatures(auth.sub, ['customers.people.view'], entityScope)
    if (!canView) {
      return NextResponse.json({ items: [], total: 0, page: 1, pageSize: query.pageSize, totalPages: 1 })
    }
    const links = await findWithDecryption(
      em,
      CustomerDealPersonLink,
      { deal: deal.id, person: { ...entityScope, kind: 'person', deletedAt: null } },
      { populate: ['person'] },
      entityScope,
    )

    // One batched read for the profile-only columns, keyed by every linked person — not one
    // query per row. The handler filters, sorts and paginates in memory below, so the batch
    // covers the whole link set rather than the page; that is fine at the expected scale of
    // tens of contacts per deal, and the in-memory pipeline is what to revisit first if it
    // ever is not.
    const personIds = links
      .map((link) => (link.person as CustomerEntity | null)?.id)
      .filter((personId): personId is string => typeof personId === 'string' && personId.length > 0)

    const profiles = personIds.length > 0
      ? await findWithDecryption(
          em,
          CustomerPersonProfile,
          {
            entity: { $in: personIds },
            tenantId: deal.tenantId,
            organizationId: deal.organizationId,
          },
          {},
          entityScope,
        )
      : []
    const profileByPersonId = new Map(
      profiles.map((profile) => [(profile.entity as { id: string }).id, profile]),
    )

    const items = links
      .map((link) => {
        const person = link.person as CustomerEntity | null
        if (!person?.id) return null
        const profile = profileByPersonId.get(person.id) ?? null
        const displayName = person.displayName ?? person.primaryEmail ?? person.id
        return {
          id: person.id,
          label: displayName,
          subtitle: person.primaryEmail ?? person.primaryPhone ?? null,
          kind: 'person',
          linkedAt: link.createdAt.toISOString(),
          isPrimary: link.isPrimary === true,
          displayName,
          primaryEmail: person.primaryEmail ?? null,
          primaryPhone: person.primaryPhone ?? null,
          status: person.status ?? null,
          lifecycleStage: person.lifecycleStage ?? null,
          jobTitle: profile?.jobTitle ?? null,
          department: profile?.department ?? null,
          createdAt: person.createdAt.toISOString(),
          organizationId: person.organizationId,
          temperature: person.temperature ?? null,
          source: person.source ?? null,
        } satisfies DealPersonItem
      })
      .filter((item): item is DealPersonItem => item !== null)

    const readableItems = await recordAccess.filterRows(E.customers.customer_entity, items, (item) => item.id)
    const filtered = query.search?.trim().length ? readableItems.filter((item) => matchesSearch(item, query.search ?? '')) : readableItems
    const sorted = sortItems(filtered, normalizeSort(query.sort))
    const total = sorted.length
    const totalPages = Math.max(1, Math.ceil(total / query.pageSize))
    const page = Math.min(query.page, totalPages)
    const start = (page - 1) * query.pageSize

    return NextResponse.json({
      items: sorted.slice(start, start + query.pageSize),
      total,
      page,
      pageSize: query.pageSize,
      totalPages,
    })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return NextResponse.json(error.body, { status: error.status })
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: translate('customers.errors.validationFailed', 'Validation failed'), details: error.issues }, { status: 400 })
    }
    reportTelemetryError(error, { module: 'customers', code: 'customers.deals.people.load_failed' })
    logger.error('customers.deals.people.GET', { err: error })
    return NextResponse.json({ error: translate('customers.errors.deal_people_load_failed', 'Failed to load linked people') }, { status: 500 })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  methods: {
    GET: {
      summary: 'List linked people for a deal',
      query: querySchema,
      responses: [
        {
          status: 200,
          description: 'Paginated linked people',
          schema: z.object({
            items: z.array(
              z.object({
                id: z.string().uuid(),
                label: z.string(),
                subtitle: z.string().nullable(),
                kind: z.literal('person'),
                linkedAt: z.string(),
                isPrimary: z.boolean(),
                displayName: z.string(),
                primaryEmail: z.string().nullable(),
                primaryPhone: z.string().nullable(),
                status: z.string().nullable(),
                lifecycleStage: z.string().nullable(),
                jobTitle: z.string().nullable(),
                department: z.string().nullable(),
                createdAt: z.string(),
                organizationId: z.string().uuid().nullable(),
                temperature: z.string().nullable(),
                source: z.string().nullable(),
              }),
            ),
            total: z.number().int().nonnegative(),
            page: z.number().int().min(1),
            pageSize: z.number().int().min(1),
            totalPages: z.number().int().min(1),
          }),
        },
      ],
    },
  },
}

import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { splitCustomFieldPayload } from '@open-mercato/shared/lib/crud/custom-fields'
import { buildIlikeTerm } from '@open-mercato/shared/lib/db/buildIlikeTerm'
import { withScopedPayload } from '@open-mercato/shared/lib/api/scoped'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { E } from '#generated/entities.ids.generated'
import { EudrDueDiligenceStatement, EudrRiskAssessment } from '../../data/entities'
import {
  EUDR_ACTIVITY_TYPES,
  EUDR_ACTOR_ROLES,
  EUDR_COMMODITIES,
  EUDR_RISK_CONCLUSIONS,
  EUDR_RISK_TIERS,
  EUDR_STATEMENT_STATUSES,
  statementCreateSchema,
  statementUpdateSchema,
} from '../../data/validators'
import {
  createEudrCrudOpenApi,
  createPagedListResponseSchema,
  defaultOkResponseSchema,
} from '../openapi'

type TranslateFn = (key: string, fallback?: string) => string

const rawBodySchema = z.object({}).passthrough()

const listSchema = z.object({
  page: z.coerce.number().min(1).default(1),
  pageSize: z.coerce.number().min(1).max(100).default(50),
  search: z.string().optional(),
  commodity: z.enum(EUDR_COMMODITIES).optional(),
  status: z.enum(EUDR_STATEMENT_STATUSES).optional(),
  orderId: z.string().uuid().optional(),
  id: z.string().uuid().optional(),
  ids: z.string().optional(),
  sortField: z.string().optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
})

type StatementListQuery = z.infer<typeof listSchema>

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['eudr.statements.view'] },
  POST: { requireAuth: true, requireFeatures: ['eudr.statements.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['eudr.statements.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['eudr.statements.manage'] },
}

export const metadata = routeMetadata

function toIsoString(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString()
  if (typeof value !== 'string' || value.length === 0) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toISOString()
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function resolveDeleteInput(parsed: unknown, ctx: { request?: Request }, translate: TranslateFn) {
  const record = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
  const body = record.body && typeof record.body === 'object' ? record.body as Record<string, unknown> : null
  const query = record.query && typeof record.query === 'object' ? record.query as Record<string, unknown> : null
  const requestId = ctx.request ? new URL(ctx.request.url).searchParams.get('id') : null
  const id = asStringOrNull(body?.id) ?? asStringOrNull(record.id) ?? asStringOrNull(query?.id) ?? requestId
  if (!id) throw new CrudHttpError(400, { error: translate('eudr.errors.statement_required', 'Due diligence statement id is required') })
  return { id }
}

export function buildFilters(query: StatementListQuery): Record<string, unknown> {
  const filters: Record<string, unknown> = {}
  if (query.id) filters.id = { $eq: query.id }
  if (query.commodity) filters.commodity = { $eq: query.commodity }
  if (query.status) filters.status = { $eq: query.status }
  if (query.orderId) filters.order_id = { $eq: query.orderId }
  const search = typeof query.search === 'string' ? query.search.trim() : ''
  if (search) {
    const searchPattern = buildIlikeTerm(search)
    filters.$or = [
      { title: { $ilike: searchPattern } },
      { reference_number: { $ilike: searchPattern } },
    ]
  }
  return filters
}

function transformStatementItem(item: unknown) {
  if (!item || typeof item !== 'object') return item
  const record = item as Record<string, unknown>
  return {
    id: record.id,
    title: record.title ?? null,
    commodity: record.commodity ?? null,
    referenceNumber: record.reference_number ?? null,
    verificationNumber: record.verification_number ?? null,
    status: record.status ?? null,
    activityType: record.activity_type ?? null,
    actorRole: record.actor_role ?? null,
    referencedStatements: Array.isArray(record.referenced_statements) ? record.referenced_statements : [],
    quantityKg: record.quantity_kg ?? null,
    supplementaryUnit: record.supplementary_unit ?? null,
    supplementaryQuantity: record.supplementary_quantity ?? null,
    orderId: record.order_id ?? null,
    submittedAt: toIsoString(record.submitted_at),
    referenceIssuedAt: toIsoString(record.reference_issued_at),
    orderSnapshot: record.order_snapshot ?? null,
    notes: record.notes ?? null,
    createdAt: toIsoString(record.created_at),
    updatedAt: toIsoString(record.updated_at),
  }
}

type StatementRiskScope = {
  tenantId: string
  userId: string
  organizationIds: string[] | null
}

function resolveStatementRiskScope(ctx: CrudCtx): StatementRiskScope | null {
  const tenantId = ctx.auth?.tenantId ?? null
  const userId = ctx.auth?.sub ?? null
  if (!tenantId || !userId) return null

  const organizationScope = ctx.organizationScope
  if (organizationScope && (
    organizationScope.tenantId !== tenantId
    || organizationScope.selectionRejected
    || organizationScope.allowedIds?.length === 0
    || organizationScope.filterIds?.length === 0
  )) {
    return null
  }

  if (Array.isArray(ctx.organizationIds)) {
    const unique = Array.from(new Set(
      ctx.organizationIds.filter((id): id is string => typeof id === 'string' && id.length > 0),
    ))
    if (!unique.length) return null
    return { tenantId, userId, organizationIds: unique }
  }

  if (typeof ctx.selectedOrganizationId === 'string' && ctx.selectedOrganizationId.length > 0) {
    return { tenantId, userId, organizationIds: [ctx.selectedOrganizationId] }
  }

  if (
    organizationScope
    && ctx.organizationIds === null
    && ctx.selectedOrganizationId === null
    && organizationScope.selectedId === null
    && organizationScope.allowedIds === null
    && organizationScope.filterIds === null
  ) {
    return { tenantId, userId, organizationIds: null }
  }

  if (typeof ctx.auth?.orgId === 'string' && ctx.auth.orgId.length > 0) {
    return { tenantId, userId, organizationIds: [ctx.auth.orgId] }
  }

  return null
}

async function resolveRiskPermittedOrganizationIds(
  rbacService: RbacService,
  userId: string,
  tenantId: string,
  organizationIds: string[],
): Promise<Set<string>> {
  const unique = Array.from(new Set(organizationIds.filter((id) => id.length > 0)))
  const permitted = new Set<string>()
  if (!unique.length) return permitted

  if (unique.length === 1) {
    const [organizationId] = unique
    const allowed = await rbacService.userHasAllFeatures(userId, ['eudr.risk.view'], {
      tenantId,
      organizationId,
    })
    if (allowed) permitted.add(organizationId)
    return permitted
  }

  if (typeof rbacService.loadOrganizationAcls === 'function') {
    const acls = await rbacService.loadOrganizationAcls(userId, tenantId, unique)
    for (const organizationId of unique) {
      const acl = acls.get(organizationId)
      if (!acl) continue
      const scopeAllowed = !acl.organizations
        || acl.organizations.includes('__all__')
        || acl.organizations.includes(organizationId)
      if (authorizeFeatures(['eudr.risk.view'], {
        grantedFeatures: acl.features,
        unrestricted: acl.isSuperAdmin,
        scopeAllowed,
      })) {
        permitted.add(organizationId)
      }
    }
    return permitted
  }

  const checks = await Promise.all(unique.map(async (organizationId) => ({
    organizationId,
    allowed: await rbacService.userHasAllFeatures(userId, ['eudr.risk.view'], {
      tenantId,
      organizationId,
    }),
  })))
  for (const entry of checks) {
    if (entry.allowed) permitted.add(entry.organizationId)
  }
  return permitted
}

const crud = makeCrudRoute({
  metadata: routeMetadata,
  orm: {
    entity: EudrDueDiligenceStatement,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  indexer: { entityType: E.eudr.eudr_due_diligence_statement },
  list: {
    schema: listSchema,
    entityId: E.eudr.eudr_due_diligence_statement,
    fields: [
      'id',
      'title',
      'commodity',
      'reference_number',
      'verification_number',
      'status',
      'activity_type',
      'actor_role',
      'referenced_statements',
      'quantity_kg',
      'supplementary_unit',
      'supplementary_quantity',
      'order_id',
      'submitted_at',
      'reference_issued_at',
      'order_snapshot',
      'notes',
      'created_at',
      'updated_at',
    ],
    sortFieldMap: {
      created_at: 'created_at',
      createdAt: 'created_at',
      updated_at: 'updated_at',
      updatedAt: 'updated_at',
      commodity: 'commodity',
      title: 'title',
      status: 'status',
      activityType: 'activity_type',
      activity_type: 'activity_type',
      referenceNumber: 'reference_number',
      quantityKg: 'quantity_kg',
    },
    buildFilters,
    transformItem: transformStatementItem,
  },
  actions: {
    create: {
      commandId: 'eudr.statements.create',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const scoped = withScopedPayload(raw ?? {}, ctx, translate)
        const { base, custom } = splitCustomFieldPayload(scoped)
        const parsed = statementCreateSchema.parse(base)
        const input = { ...parsed, tenantId: scoped.tenantId, organizationId: scoped.organizationId }
        return Object.keys(custom).length ? { ...input, customFields: custom } : input
      },
      response: ({ result }) => ({ id: result?.entityId ?? result?.id ?? null }),
      status: 201,
    },
    update: {
      commandId: 'eudr.statements.update',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const scoped = withScopedPayload(raw ?? {}, ctx, translate)
        const { base, custom } = splitCustomFieldPayload(scoped)
        const parsed = statementUpdateSchema.parse(base)
        const input = { ...parsed, tenantId: scoped.tenantId, organizationId: scoped.organizationId }
        return Object.keys(custom).length ? { ...input, customFields: custom } : input
      },
      response: ({ result }) => {
        const updatedAt = result?.updatedAt
        return {
          ok: true,
          updatedAt: updatedAt instanceof Date ? updatedAt.toISOString() : (typeof updatedAt === 'string' ? updatedAt : null),
        }
      },
    },
    delete: {
      commandId: 'eudr.statements.delete',
      schema: rawBodySchema,
      mapInput: async ({ parsed, ctx }) => {
        const { translate } = await resolveTranslations()
        return resolveDeleteInput(parsed, ctx, translate)
      },
      response: () => ({ ok: true }),
    },
  },
  hooks: {
    afterList: async (payload, ctx) => {
      const items: unknown[] = Array.isArray(payload?.items) ? payload.items : []
      if (!items.length) return
      for (const item of items) {
        if (item && typeof item === 'object') delete (item as Record<string, unknown>).latestRisk
      }
      const scope = resolveStatementRiskScope(ctx)
      if (!scope) return
      const statementIds = Array.from(new Set(
        items
          .map((item) => (item && typeof item === 'object' ? asStringOrNull((item as Record<string, unknown>).id) : null))
          .filter((id): id is string => id !== null && id.length > 0),
      ))
      if (!statementIds.length) return

      const em = ctx.container.resolve('em') as EntityManager
      const orgIdByStatementId = new Map<string, string>()

      if (scope.organizationIds !== null && scope.organizationIds.length === 1) {
        const [singleOrganizationId] = scope.organizationIds
        for (const id of statementIds) {
          orgIdByStatementId.set(id, singleOrganizationId)
        }
      } else {
        const statementWhere: FilterQuery<EudrDueDiligenceStatement> = {
          id: { $in: statementIds },
          deletedAt: null,
          tenantId: scope.tenantId,
          ...(scope.organizationIds ? { organizationId: { $in: scope.organizationIds } } : {}),
        }
        const statementRows = await em.find(EudrDueDiligenceStatement, statementWhere, {
          fields: ['id', 'organizationId'],
        })
        for (const row of statementRows) {
          if (typeof row.id === 'string' && typeof row.organizationId === 'string' && row.organizationId.length > 0) {
            orgIdByStatementId.set(row.id, row.organizationId)
          }
        }
      }

      const distinctOrganizationIds = Array.from(new Set(orgIdByStatementId.values()))
      if (!distinctOrganizationIds.length) return

      let permittedOrganizationIds: Set<string>
      try {
        const rbacService = ctx.container.resolve('rbacService') as RbacService
        permittedOrganizationIds = await resolveRiskPermittedOrganizationIds(
          rbacService,
          scope.userId,
          scope.tenantId,
          distinctOrganizationIds,
        )
      } catch (error) {
        reportTelemetryError(error, { module: 'eudr', code: 'eudr.statements_risk_rbac_failed' })
        return
      }
      if (!permittedOrganizationIds.size) return

      const permittedStatementIds = statementIds.filter((id) => {
        const organizationId = orgIdByStatementId.get(id)
        return organizationId !== undefined && permittedOrganizationIds.has(organizationId)
      })
      if (!permittedStatementIds.length) return

      const permittedOrgList = Array.from(permittedOrganizationIds)
      const where: FilterQuery<EudrRiskAssessment> = {
        statementId: { $in: permittedStatementIds },
        deletedAt: null,
        tenantId: scope.tenantId,
        organizationId: permittedOrgList.length === 1 ? permittedOrgList[0] : { $in: permittedOrgList },
      }
      const assessments = await em.find(EudrRiskAssessment, where, {
        fields: ['id', 'statementId', 'organizationId', 'conclusion', 'overallTier', 'reviewDueAt', 'assessedAt', 'createdAt'],
        orderBy: { assessedAt: 'DESC', createdAt: 'DESC', id: 'DESC' },
      })
      const latestByStatementId = new Map<string, Pick<EudrRiskAssessment, 'id' | 'statementId' | 'organizationId' | 'conclusion' | 'overallTier' | 'reviewDueAt' | 'assessedAt' | 'createdAt'>>()
      for (const assessment of assessments) {
        const expectedOrganizationId = orgIdByStatementId.get(assessment.statementId)
        if (!expectedOrganizationId || assessment.organizationId !== expectedOrganizationId) continue
        if (latestByStatementId.has(assessment.statementId)) continue
        latestByStatementId.set(assessment.statementId, assessment)
      }
      for (const item of items) {
        if (!item || typeof item !== 'object') continue
        const record = item as Record<string, unknown>
        const id = asStringOrNull(record.id)
        if (!id) continue
        const statementOrganizationId = orgIdByStatementId.get(id)
        if (!statementOrganizationId || !permittedOrganizationIds.has(statementOrganizationId)) continue
        const latest = latestByStatementId.get(id) ?? null
        record.latestRisk = latest
          ? {
              conclusion: latest.conclusion,
              overallTier: latest.overallTier,
              reviewDueAt: toIsoString(latest.reviewDueAt),
            }
          : null
      }
    },
  },
})

export const GET = crud.GET
export const POST = crud.POST
export const PUT = crud.PUT
export const DELETE = crud.DELETE

const statementListItemSchema = z.object({
  id: z.string().uuid(),
  title: z.string().nullable().optional(),
  commodity: z.enum(EUDR_COMMODITIES).nullable().optional(),
  referenceNumber: z.string().nullable().optional(),
  verificationNumber: z.string().nullable().optional(),
  status: z.enum(EUDR_STATEMENT_STATUSES).nullable().optional(),
  activityType: z.enum(EUDR_ACTIVITY_TYPES).nullable().optional(),
  actorRole: z.enum(EUDR_ACTOR_ROLES).nullable().optional(),
  referencedStatements: z.array(z.object({
    referenceNumber: z.string(),
    verificationNumber: z.string().nullable().optional(),
  })).optional(),
  quantityKg: z.union([z.string(), z.number()]).nullable().optional(),
  supplementaryUnit: z.string().nullable().optional(),
  supplementaryQuantity: z.union([z.string(), z.number()]).nullable().optional(),
  orderId: z.string().uuid().nullable().optional(),
  submittedAt: z.string().nullable().optional(),
  referenceIssuedAt: z.string().nullable().optional(),
  orderSnapshot: z.object({
    orderNumber: z.string().nullable().optional(),
  }).nullable().optional(),
  notes: z.string().nullable().optional(),
  latestRisk: z.object({
    conclusion: z.enum(EUDR_RISK_CONCLUSIONS),
    overallTier: z.enum(EUDR_RISK_TIERS),
    reviewDueAt: z.string().nullable(),
  }).nullable().optional(),
  createdAt: z.string().nullable().optional(),
  updatedAt: z.string().nullable().optional(),
})

export const openApi = createEudrCrudOpenApi({
  resourceName: 'Due diligence statement',
  querySchema: listSchema,
  listResponseSchema: createPagedListResponseSchema(statementListItemSchema),
  create: {
    schema: statementCreateSchema,
    description: 'Creates an EUDR due diligence statement for the scoped organization.',
  },
  update: {
    schema: statementUpdateSchema,
    responseSchema: defaultOkResponseSchema,
    description: 'Updates an EUDR due diligence statement.',
  },
  del: {
    schema: z.object({ id: z.string().uuid() }),
    responseSchema: defaultOkResponseSchema,
    description: 'Deletes an EUDR due diligence statement by id. Request body or query may provide the identifier.',
  },
})

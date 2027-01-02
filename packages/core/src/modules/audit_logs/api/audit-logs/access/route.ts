import { NextResponse } from 'next/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveReadScope } from '@open-mercato/core/modules/directory/utils/readScope'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { AccessLogService, resolveAccessLogRetentionConfig } from '@open-mercato/core/modules/audit_logs/services/accessLogService'
import type { EntityManager } from '@mikro-orm/postgresql'
import { loadAuditLogDisplayMaps } from '../display'
import { canViewTenantAuditLogs, requireResolvedTenantScope, validateAuditLogOrganizationIdBeforeNormalization } from '../readScope'
import {
  buildCrudErrorResponse,
  resolveAuthorizedAuditReadScope,
} from '@open-mercato/core/modules/audit_logs/lib/authorizedOrgScope'
import { listAccessLogsWithReadScope } from '@open-mercato/core/modules/audit_logs/lib/readScopeBridge'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['audit_logs.view_self'] },
}

const auditAccessQuerySchema = z.object({
  organizationId: z.string().uuid().describe('Limit results to a specific organization').optional(),
  actorUserId: z.string().uuid().describe('Filter by actor user id. Honored only for callers holding `audit_logs.view_tenant` for the organization being read.').optional(),
  actorScope: z
    .enum(['self', 'all'])
    .describe('`self` (default) lists only the caller\'s own entries. `all` lists entries of every actor and is honored only for callers holding `audit_logs.view_tenant` for the organization being read (without `organizationId`: a grant not limited to particular organizations); others silently keep `self`. Ignored when `actorUserId` is set.')
    .optional(),
  resourceKind: z.string().describe('Restrict to a resource kind such as `order` or `product`').optional(),
  accessType: z.string().describe('Access type filter, e.g. `read` or `export`').optional(),
  page: z.string().describe('Page number (default 1)').optional(),
  pageSize: z.string().describe('Page size (default 50)').optional(),
  limit: z.string().describe('Explicit maximum number of records when paginating manually').optional(),
  before: z.string().describe('Return logs created before this ISO-8601 timestamp').optional(),
  after: z.string().describe('Return logs created after this ISO-8601 timestamp').optional(),
})

const auditAccessItemSchema = z.object({
  id: z.string(),
  resourceKind: z.string(),
  resourceId: z.string(),
  accessType: z.string(),
  actorUserId: z.string().uuid().nullable(),
  actorUserName: z.string().nullable(),
  tenantId: z.string().uuid().nullable(),
  tenantName: z.string().nullable(),
  organizationId: z.string().uuid().nullable(),
  organizationName: z.string().nullable(),
  fields: z.array(z.string()),
  context: z.record(z.string(), z.unknown()).nullable(),
  createdAt: z.string(),
})

const auditAccessRetentionSchema = z.object({
  coreRetentionDays: z.number().describe('Retention window in days for core resource kinds'),
  nonCoreRetentionHours: z.number().describe('Retention window in hours for non-core resource kinds'),
  coreResourceKinds: z.array(z.string()).describe('Resource kinds retained for the core retention window'),
})

const auditAccessResponseSchema = z.object({
  items: z.array(auditAccessItemSchema),
  canViewTenant: z.boolean().describe('Whether the caller holds `audit_logs.view_tenant` for the organization this request read'),
  page: z.number().int(),
  pageSize: z.number().int(),
  total: z.number().int(),
  totalPages: z.number().int(),
  retention: auditAccessRetentionSchema.optional().describe('Effective access log retention policy'),
})

const errorSchema = z.object({
  error: z.string(),
})

function parseDate(value: string | null): Date | undefined {
  if (!value) return undefined
  const ts = Date.parse(value)
  if (Number.isNaN(ts)) return undefined
  return new Date(ts)
}

function parseNumber(param: string | null, { min, max, fallback }: { min: number; max: number; fallback: number }) {
  if (!param) return fallback
  const value = Number(param)
  if (!Number.isFinite(value)) return fallback
  const normalized = Math.trunc(value)
  if (Number.isNaN(normalized)) return fallback
  return Math.min(Math.max(normalized, min), max)
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const tenantScopeGuard = requireResolvedTenantScope(auth)
  if (tenantScopeGuard) return tenantScopeGuard

  const container = await createRequestContainer()
  const url = new URL(req.url)
  const queryOrgId = url.searchParams.get('organizationId')
  const { scope: rawReadScope, organizationId, featureContext } = await resolveReadScope({
    container,
    auth,
    request: req,
    requestedOrganizationId: queryOrgId,
  })
  let authorizedScope: ReturnType<typeof resolveAuthorizedAuditReadScope>
  try {
    authorizedScope = resolveAuthorizedAuditReadScope({
      auth,
      featureContext,
      readScope: rawReadScope,
      organizationId,
      request: req,
      emptyScopeBehavior: 'empty',
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      const { translate } = await resolveTranslations()
      return buildCrudErrorResponse(err, { translate })
    }
    throw err
  }
  const { readScope, scopedAuth } = authorizedScope

  const rbac = (container.resolve('rbacService') as RbacService)
  const accessLogs = (container.resolve('accessLogService') as AccessLogService)
  const em = (container.resolve('em') as EntityManager)

  const actorQuery = url.searchParams.get('actorUserId')
  const actorScope = url.searchParams.get('actorScope') === 'all' ? 'all' : 'self'
  const resourceKind = url.searchParams.get('resourceKind')
  const accessType = url.searchParams.get('accessType')
  const page = parseNumber(url.searchParams.get('page'), { min: 1, max: 1000000, fallback: 1 })
  const pageSize = parseNumber(url.searchParams.get('pageSize'), { min: 1, max: 200, fallback: 50 })
  const before = parseDate(url.searchParams.get('before'))
  const after = parseDate(url.searchParams.get('after'))

  const canViewTenant = await canViewTenantAuditLogs({ rbac, auth: scopedAuth, organizationId, requestedOrganizationId: queryOrgId })

  let actorUserId: string | undefined = scopedAuth.sub
  if (canViewTenant && actorQuery) {
    actorUserId = actorQuery
  } else if (canViewTenant && actorScope === 'all') {
    actorUserId = undefined
  }

  let list: Awaited<ReturnType<AccessLogService['listScoped']>>
  try {
    validateAuditLogOrganizationIdBeforeNormalization(organizationId)
    list = await listAccessLogsWithReadScope(accessLogs, readScope, {
      actorUserId,
      resourceKind: resourceKind ?? undefined,
      accessType: accessType ?? undefined,
      page,
      pageSize,
      limit: url.searchParams.get('limit') ? parseNumber(url.searchParams.get('limit'), { min: 1, max: 200, fallback: pageSize }) : undefined,
      before,
      after,
    })
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: 'Validation failed', details: err.issues }, { status: 400 })
    }
    throw err
  }

  const { translate } = await resolveTranslations()
  const displayMaps = await loadAuditLogDisplayMaps(em, list.items, { translate })

  const items = list.items.map((entry) => ({
    id: entry.id,
    resourceKind: entry.resourceKind,
    resourceId: entry.resourceId,
    accessType: entry.accessType,
    actorUserId: entry.actorUserId,
    actorUserName: entry.actorUserId ? displayMaps.actors[entry.id] ?? null : null,
    tenantId: entry.tenantId,
    tenantName: entry.tenantId ? displayMaps.tenants[entry.tenantId] ?? null : null,
    organizationId: entry.organizationId,
    organizationName: entry.organizationId
      ? (displayMaps.organizationsByEntry
          ? displayMaps.organizationsByEntry[entry.id] ?? null
          : displayMaps.organizations[entry.organizationId] ?? null)
      : null,
    fields: entry.fieldsJson ?? [],
    context: entry.contextJson,
    createdAt: entry.createdAt?.toISOString?.() ?? entry.createdAt,
  }))

  const retentionConfig = resolveAccessLogRetentionConfig()

  return NextResponse.json({
    items,
    canViewTenant,
    page: list.page,
    pageSize: list.pageSize,
    total: list.total,
    totalPages: list.totalPages,
    retention: {
      coreRetentionDays: retentionConfig.coreRetentionDays,
      nonCoreRetentionHours: retentionConfig.nonCoreRetentionHours,
      coreResourceKinds: retentionConfig.coreResourceKinds,
    },
  })
}

export const openApi: OpenApiRouteDoc = {
  summary: 'List access audit logs',
  description: 'Retrieve read-only audit log entries detailing resource access within the current tenant or organization.',
  methods: {
    GET: {
      summary: 'Retrieve access logs',
      description:
        'Fetches paginated access audit logs scoped to the authenticated user. Tenant administrators can optionally expand the search to other actors or organizations.',
      query: auditAccessQuerySchema,
      responses: [
        { status: 200, description: 'Access logs returned successfully', schema: auditAccessResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid filters supplied', schema: errorSchema },
        { status: 401, description: 'Authentication required', schema: errorSchema },
        { status: 403, description: 'Caller has no resolved tenant scope and is not a superadmin', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
      ],
    },
  },
}

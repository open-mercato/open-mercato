import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findAndCountWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runBusinessRuleWrite } from '../write'
import {
  resolveBusinessRulesListScope,
  resolveRequestAuth,
  type BusinessRulesRouteContext,
} from '../scope'
import { BusinessRule } from '../../data/entities'
import type { EntityManager } from '@mikro-orm/postgresql'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import {
  createBusinessRuleRequestSchema,
  updateBusinessRuleSchema,
  ruleTypeSchema,
} from '../../data/validators'

const optionalBooleanQuerySchema = z.preprocess((value) => {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const parsed = parseBooleanToken(value)
    return parsed === null ? value : parsed
  }
  return value
}, z.boolean().optional())

const querySchema = z.looseObject({
  id: z.uuid().optional(),
  page: z.coerce.number().min(1).default(1),
  pageSize: z.coerce.number().min(1).max(100).default(50),
  search: z.string().optional(),
  ruleId: z.string().optional(),
  ruleType: ruleTypeSchema.optional(),
  entityType: z.string().optional(),
  eventType: z.string().optional(),
  enabled: optionalBooleanQuerySchema,
  ruleCategory: z.string().optional(),
  sortField: z.string().optional(),
  sortDir: z.enum(['asc', 'desc']).optional().default('desc'),
})

const ruleListItemSchema = z.object({
  id: z.string().uuid(),
  ruleId: z.string(),
  ruleName: z.string(),
  description: z.string().nullable(),
  ruleType: ruleTypeSchema,
  ruleCategory: z.string().nullable(),
  entityType: z.string(),
  eventType: z.string().nullable(),
  enabled: z.boolean(),
  priority: z.number(),
  version: z.number(),
  effectiveFrom: z.string().nullable(),
  effectiveTo: z.string().nullable(),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

const ruleListResponseSchema = z.object({
  items: z.array(ruleListItemSchema),
  total: z.number().int().nonnegative(),
  totalPages: z.number().int().positive(),
})

const ruleCreateResponseSchema = z.object({
  id: z.string().uuid(),
})

const okResponseSchema = z.object({
  ok: z.literal(true),
})

const errorResponseSchema = z.object({
  error: z.string(),
})

const conflictErrorResponseSchema = z.object({
  error: z.string(),
  fieldErrors: z.record(z.string(), z.string()).optional(),
})

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['business_rules.view'] },
  POST: { requireAuth: true, requireFeatures: ['business_rules.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['business_rules.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['business_rules.manage'] },
}

export const metadata = routeMetadata

export async function GET(req: Request, ctx?: BusinessRulesRouteContext) {
  const auth = await resolveRequestAuth(req, ctx)
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const url = new URL(req.url)
  const parsed = querySchema.safeParse({
    id: url.searchParams.get('id') || undefined,
    page: url.searchParams.get('page') || undefined,
    pageSize: url.searchParams.get('pageSize') || undefined,
    search: url.searchParams.get('search') || undefined,
    ruleId: url.searchParams.get('ruleId') || undefined,
    ruleType: url.searchParams.get('ruleType') || undefined,
    entityType: url.searchParams.get('entityType') || undefined,
    eventType: url.searchParams.get('eventType') || undefined,
    enabled: url.searchParams.get('enabled') || undefined,
    ruleCategory: url.searchParams.get('ruleCategory') || undefined,
    sortField: url.searchParams.get('sortField') || undefined,
    sortDir: url.searchParams.get('sortDir') || undefined,
  })

  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid query parameters' }, { status: 400 })
  }

  const container = await createRequestContainer()
  const resolvedScope = await resolveBusinessRulesListScope({ container, auth, request: req })
  if (!resolvedScope.ok) return resolvedScope.response

  const em = container.resolve('em') as EntityManager

  const { id, page, pageSize, search, ruleId, ruleType, entityType, eventType, enabled, ruleCategory, sortField, sortDir } = parsed.data

  const filters: Record<string, any> = {
    tenantId: resolvedScope.tenantId,
    deletedAt: null,
  }
  if (resolvedScope.organizationFilter !== undefined) {
    filters.organizationId = resolvedScope.organizationFilter
  }

  if (id) filters.id = id
  if (ruleId) filters.ruleId = { $ilike: `%${escapeLikePattern(ruleId)}%` }
  if (search) {
    const pattern = `%${escapeLikePattern(search)}%`
    filters.$or = [{ ruleName: { $ilike: pattern } }, { ruleId: { $ilike: pattern } }]
  }
  if (ruleType) filters.ruleType = ruleType
  if (entityType) filters.entityType = entityType
  if (eventType) filters.eventType = eventType
  if (enabled !== undefined) filters.enabled = enabled
  if (ruleCategory) filters.ruleCategory = ruleCategory

  const sortFieldMap: Record<string, string> = {
    ruleId: 'ruleId',
    ruleName: 'ruleName',
    ruleType: 'ruleType',
    entityType: 'entityType',
    priority: 'priority',
    createdAt: 'createdAt',
    updatedAt: 'updatedAt',
  }

  const orderByField = sortField && sortFieldMap[sortField] ? sortFieldMap[sortField] : 'priority'
  const orderBy = { [orderByField]: sortDir, ruleId: 'asc' as const }

  const [rows, count] = await findAndCountWithDecryption(
    em,
    BusinessRule,
    filters,
    {
      limit: pageSize,
      offset: (page - 1) * pageSize,
      orderBy,
    },
    { tenantId: resolvedScope.tenantId, organizationId: resolvedScope.decryptOrganizationId },
  )

  const items = rows.map((rule) => ({
    id: rule.id,
    ruleId: rule.ruleId,
    ruleName: rule.ruleName,
    description: rule.description ?? null,
    ruleType: rule.ruleType,
    ruleCategory: rule.ruleCategory ?? null,
    entityType: rule.entityType,
    eventType: rule.eventType ?? null,
    enabled: rule.enabled,
    priority: rule.priority,
    version: rule.version,
    effectiveFrom: rule.effectiveFrom ? rule.effectiveFrom.toISOString() : null,
    effectiveTo: rule.effectiveTo ? rule.effectiveTo.toISOString() : null,
    tenantId: rule.tenantId,
    organizationId: rule.organizationId,
    createdAt: rule.createdAt.toISOString(),
    updatedAt: rule.updatedAt.toISOString(),
  }))

  const totalPages = Math.max(1, Math.ceil(count / pageSize))

  return NextResponse.json({ items, total: count, totalPages })
}

export async function POST(req: Request, ctx?: BusinessRulesRouteContext) {
  return runBusinessRuleWrite(req, 'business_rules.rule.create', undefined, ctx)
}

export async function PUT(req: Request, ctx?: BusinessRulesRouteContext) {
  return runBusinessRuleWrite(req, 'business_rules.rule.update', undefined, ctx)
}

export async function DELETE(req: Request, ctx?: BusinessRulesRouteContext) {
  return runBusinessRuleWrite(req, 'business_rules.rule.delete', undefined, ctx)
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Business Rules',
  summary: 'Business rule management',
  methods: {
    GET: {
      summary: 'List business rules',
      description: 'Returns business rules for the current tenant and organization with filtering and pagination.',
      query: querySchema,
      responses: [
        { status: 200, description: 'Business rules collection', schema: ruleListResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid query parameters', schema: errorResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorResponseSchema },
      ],
    },
    POST: {
      summary: 'Create business rule',
      description: 'Creates a new business rule for the current tenant and organization.',
      requestBody: {
        contentType: 'application/json',
        schema: createBusinessRuleRequestSchema,
      },
      responses: [
        {
          status: 201,
          description: 'Business rule created',
          schema: ruleCreateResponseSchema,
        },
      ],
      errors: [
        { status: 400, description: 'Invalid payload', schema: errorResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorResponseSchema },
        { status: 409, description: 'The Rule ID is active in this organization or reserved by a legacy tenant-wide constraint', schema: conflictErrorResponseSchema },
      ],
    },
    PUT: {
      summary: 'Update business rule',
      description: 'Updates an existing business rule.',
      requestBody: {
        contentType: 'application/json',
        schema: updateBusinessRuleSchema,
      },
      responses: [
        {
          status: 200,
          description: 'Business rule updated',
          schema: okResponseSchema,
        },
      ],
      errors: [
        { status: 400, description: 'Invalid payload', schema: errorResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorResponseSchema },
        { status: 404, description: 'Business rule not found', schema: errorResponseSchema },
        { status: 409, description: 'The Rule ID is active in this organization or reserved by a legacy tenant-wide constraint', schema: conflictErrorResponseSchema },
      ],
    },
    DELETE: {
      summary: 'Delete business rule',
      description: 'Soft deletes a business rule by identifier.',
      query: z.object({ id: z.string().uuid().describe('Business rule identifier') }),
      responses: [
        { status: 200, description: 'Business rule deleted', schema: okResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid identifier', schema: errorResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorResponseSchema },
        { status: 404, description: 'Business rule not found', schema: errorResponseSchema },
      ],
    },
  },
}

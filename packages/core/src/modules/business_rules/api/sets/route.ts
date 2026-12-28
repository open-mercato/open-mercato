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
import { RuleSet } from '../../data/entities'
import type { EntityManager } from '@mikro-orm/postgresql'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import {
  createRuleSetRequestSchema,
  updateRuleSetSchema,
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
  id: z.string().uuid().optional(),
  page: z.coerce.number().min(1).default(1),
  pageSize: z.coerce.number().min(1).max(100).default(50),
  search: z.string().optional(),
  setId: z.string().optional(),
  enabled: optionalBooleanQuerySchema,
  sortField: z.string().optional(),
  sortDir: z.enum(['asc', 'desc']).optional().default('asc'),
})

const ruleSetListItemSchema = z.object({
  id: z.string().uuid(),
  setId: z.string(),
  setName: z.string(),
  description: z.string().nullable(),
  enabled: z.boolean(),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
  createdBy: z.string().nullable(),
  updatedBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

const ruleSetListResponseSchema = z.object({
  items: z.array(ruleSetListItemSchema),
  total: z.number().int().nonnegative(),
  totalPages: z.number().int().positive(),
})

const ruleSetCreateResponseSchema = z.object({
  id: z.string().uuid(),
})

const okResponseSchema = z.object({
  ok: z.literal(true),
})

const errorResponseSchema = z.object({
  error: z.string(),
})

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['business_rules.view'] },
  POST: { requireAuth: true, requireFeatures: ['business_rules.manage_sets'] },
  PUT: { requireAuth: true, requireFeatures: ['business_rules.manage_sets'] },
  DELETE: { requireAuth: true, requireFeatures: ['business_rules.manage_sets'] },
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
    setId: url.searchParams.get('setId') || undefined,
    enabled: url.searchParams.get('enabled') || undefined,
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

  const { id, page, pageSize, search, setId, enabled, sortField, sortDir } = parsed.data

  const filters: Record<string, any> = {
    tenantId: resolvedScope.tenantId,
    deletedAt: null,
  }
  if (resolvedScope.organizationFilter !== undefined) {
    filters.organizationId = resolvedScope.organizationFilter
  }

  if (id) filters.id = id
  if (setId) filters.setId = { $ilike: `%${escapeLikePattern(setId)}%` }
  if (search) {
    const pattern = `%${escapeLikePattern(search)}%`
    filters.$or = [{ setName: { $ilike: pattern } }, { setId: { $ilike: pattern } }]
  }
  if (enabled !== undefined) filters.enabled = enabled

  const sortFieldMap: Record<string, string> = {
    setId: 'setId',
    setName: 'setName',
    enabled: 'enabled',
    createdAt: 'createdAt',
    updatedAt: 'updatedAt',
  }

  const orderByField = sortField && sortFieldMap[sortField] ? sortFieldMap[sortField] : 'setId'
  const orderBy = { [orderByField]: sortDir }

  const [rows, count] = await findAndCountWithDecryption(
    em,
    RuleSet,
    filters,
    {
      limit: pageSize,
      offset: (page - 1) * pageSize,
      orderBy,
    },
    { tenantId: resolvedScope.tenantId, organizationId: resolvedScope.decryptOrganizationId },
  )

  const items = rows.map((set) => ({
    id: set.id,
    setId: set.setId,
    setName: set.setName,
    description: set.description ?? null,
    enabled: set.enabled,
    tenantId: set.tenantId,
    organizationId: set.organizationId,
    createdBy: set.createdBy ?? null,
    updatedBy: set.updatedBy ?? null,
    createdAt: set.createdAt.toISOString(),
    updatedAt: set.updatedAt.toISOString(),
  }))

  const totalPages = Math.max(1, Math.ceil(count / pageSize))

  return NextResponse.json({ items, total: count, totalPages })
}

export async function POST(req: Request, ctx?: BusinessRulesRouteContext) {
  return runBusinessRuleWrite(req, 'business_rules.rule_set.create', undefined, ctx)
}

export async function PUT(req: Request, ctx?: BusinessRulesRouteContext) {
  return runBusinessRuleWrite(req, 'business_rules.rule_set.update', undefined, ctx)
}

export async function DELETE(req: Request, ctx?: BusinessRulesRouteContext) {
  return runBusinessRuleWrite(req, 'business_rules.rule_set.delete', undefined, ctx)
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Business Rules',
  summary: 'Rule set management',
  methods: {
    GET: {
      summary: 'List rule sets',
      description: 'Returns rule sets for the current tenant and organization with filtering and pagination.',
      query: querySchema,
      responses: [
        { status: 200, description: 'Rule sets collection', schema: ruleSetListResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid query parameters', schema: errorResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorResponseSchema },
      ],
    },
    POST: {
      summary: 'Create rule set',
      description: 'Creates a new rule set for organizing business rules.',
      requestBody: {
        contentType: 'application/json',
        schema: createRuleSetRequestSchema,
      },
      responses: [
        {
          status: 201,
          description: 'Rule set created',
          schema: ruleSetCreateResponseSchema,
        },
      ],
      errors: [
        { status: 400, description: 'Invalid payload', schema: errorResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorResponseSchema },
      ],
    },
    PUT: {
      summary: 'Update rule set',
      description: 'Updates an existing rule set.',
      requestBody: {
        contentType: 'application/json',
        schema: updateRuleSetSchema,
      },
      responses: [
        {
          status: 200,
          description: 'Rule set updated',
          schema: okResponseSchema,
        },
      ],
      errors: [
        { status: 400, description: 'Invalid payload', schema: errorResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorResponseSchema },
        { status: 404, description: 'Rule set not found', schema: errorResponseSchema },
      ],
    },
    DELETE: {
      summary: 'Delete rule set',
      description: 'Soft deletes a rule set by identifier.',
      query: z.object({ id: z.string().uuid().describe('Rule set identifier') }),
      responses: [
        { status: 200, description: 'Rule set deleted', schema: okResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid identifier', schema: errorResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorResponseSchema },
        { status: 404, description: 'Rule set not found', schema: errorResponseSchema },
      ],
    },
  },
}

import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
<<<<<<< HEAD
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
=======
import { findAndCountWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runBusinessRuleWrite } from '../write'
import {
  resolveBusinessRulesListScope,
  resolveRequestAuth,
  type BusinessRulesRouteContext,
} from '../scope'
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
import { BusinessRule } from '../../data/entities'
import type { EntityManager } from '@mikro-orm/postgresql'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import {
  createBusinessRuleRequestSchema,
  updateBusinessRuleSchema,
  createLocalizedBusinessRuleSchema,
  createLocalizedUpdateBusinessRuleSchema,
  businessRuleFilterSchema,
  ruleTypeSchema,
  isEffectiveDateRangeInverted,
} from '../../data/validators'
import {
  invalidateBusinessRuleDiscoveryCache,
  resolveBusinessRuleDiscoveryCache,
} from '../../lib/rule-engine'
import {
  validateOpenMercatoCallActions,
  type OpenMercatoCallValidationOptions,
} from '../../lib/openmercato-call-options'
import type { RbacService } from '../../../auth/services/rbacService'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('business_rules').child({ component: 'rules-api' })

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

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['business_rules.view'] },
  POST: { requireAuth: true, requireFeatures: ['business_rules.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['business_rules.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['business_rules.manage'] },
}

export const metadata = routeMetadata

<<<<<<< HEAD
function hasOpenMercatoCallAction(actions: unknown): boolean {
  return Array.isArray(actions)
    && actions.some((action) => action && typeof action === 'object' && (action as { type?: unknown }).type === 'CALL_OPEN_MERCATO')
}

type RequestContainer = ReturnType<typeof createRequestContainer> extends Promise<infer T> ? T : never
type RouteTranslator = Awaited<ReturnType<typeof resolveTranslations>>['t']

function buildOpenMercatoCallValidationOptions(
  container: RequestContainer,
  auth: NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>,
  t: RouteTranslator,
): OpenMercatoCallValidationOptions {
  return {
    grant: {
      rbacService: container.resolve('rbacService') as RbacService,
      actorId: auth.sub ?? null,
    },
    t: (key, fallback, params) => t(key, fallback, params),
  }
}

function openMercatoCallValidationError(errors: string[], t: RouteTranslator): Response {
  return NextResponse.json(
    {
      error: t('business_rules.errors.validationFailedWithDetails', 'Validation failed: {{details}}', {
        details: errors.join(', '),
      }),
    },
    { status: 400 },
  )
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry
    return Object.fromEntries(
      Object.entries(entry as Record<string, unknown>)
        .filter(([, nested]) => nested !== undefined)
        .sort(([left], [right]) => left.localeCompare(right)),
    )
  })
}

function matchesStoredValue(next: unknown, stored: unknown): boolean {
  if (stored instanceof Date) {
    const nextTime = next instanceof Date ? next.getTime() : typeof next === 'string' ? Date.parse(next) : Number.NaN
    return nextTime === stored.getTime()
  }
  return canonicalJson(next) === canonicalJson(stored)
}

function isDisableOnlyUpdate(data: Record<string, unknown>, rule: BusinessRule): boolean {
  if (data.enabled !== false) return false
  const stored = rule as unknown as Record<string, unknown>
  return Object.entries(data).every(([key, value]) =>
    key === 'id' || key === 'enabled' || value === undefined || matchesStoredValue(value, stored[key]))
}

async function requireOpenMercatoCallConfiguratorAccess(
  container: ReturnType<typeof createRequestContainer> extends Promise<infer T> ? T : never,
  auth: NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>,
): Promise<Response | null> {
  if (!auth.sub) {
    return NextResponse.json(
      { error: 'Forbidden', requiredFeatures: ['api_keys.create'] },
      { status: 403 },
    )
  }

  const rbac = container.resolve('rbacService') as {
    userHasAllFeatures?: (
      userId: string,
      required: string[],
      scope: { tenantId: string | null; organizationId: string | null },
    ) => Promise<boolean>
  } | undefined
  const allowed = await rbac?.userHasAllFeatures?.(auth.sub, ['api_keys.create'], {
    tenantId: auth.tenantId ?? null,
    organizationId: auth.orgId ?? null,
  })
  if (allowed) return null

  return NextResponse.json(
    { error: 'Forbidden', requiredFeatures: ['api_keys.create'] },
    { status: 403 },
  )
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
=======
export async function GET(req: Request, ctx?: BusinessRulesRouteContext) {
  const auth = await resolveRequestAuth(req, ctx)
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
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

<<<<<<< HEAD
export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  if (!auth.tenantId || !auth.orgId) {
    return NextResponse.json({ error: 'Tenant and organization context required' }, { status: 400 })
  }
  const tenantId = auth.tenantId
  const organizationId = auth.orgId

  const container = await createRequestContainer()
  const em = container.resolve('em') as EntityManager
  const cache = resolveBusinessRuleDiscoveryCache(container.resolve)

  let body: any
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const payload = {
    ...body,
    tenantId,
    organizationId,
    createdBy: auth.sub ?? auth.email ?? null,
  }

  const { t } = await resolveTranslations()
  const schema = createLocalizedBusinessRuleSchema(t)
  const parsed = schema.safeParse(payload)
  if (!parsed.success) {
    const errors = parsed.error.issues.map(e => `${e.path.join('.')}: ${e.message}`)
    return NextResponse.json({ error: `Validation failed: ${errors.join(', ')}` }, { status: 400 })
  }

  if (hasOpenMercatoCallAction(parsed.data.successActions) || hasOpenMercatoCallAction(parsed.data.failureActions)) {
    const accessError = await requireOpenMercatoCallConfiguratorAccess(container, auth)
    if (accessError) return accessError
  }

  const validationOptions = buildOpenMercatoCallValidationOptions(container, auth, t)
  const actionErrors = [
    ...await validateOpenMercatoCallActions(em as EntityManager, parsed.data.successActions, {
      tenantId,
      organizationId,
    }, undefined, validationOptions),
    ...await validateOpenMercatoCallActions(em as EntityManager, parsed.data.failureActions, {
      tenantId,
      organizationId,
    }, undefined, validationOptions),
  ]
  if (actionErrors.length > 0) {
    return openMercatoCallValidationError(actionErrors, t)
  }

  const data = {
    ...parsed.data,
    conditionExpression: parsed.data.conditionExpression ?? null,
  }

  const rule = em.create(BusinessRule, data)

  try {
    await em.persist(rule).flush()
    await invalidateBusinessRuleDiscoveryCache(cache, rule.tenantId, rule.organizationId)
  } catch (error) {
    if (isUniqueViolation(error)) {
      return NextResponse.json(
        {
          error: t('business_rules.errors.duplicateRuleId', { ruleId: parsed.data.ruleId }),
          fieldErrors: { ruleId: t('business_rules.errors.duplicateRuleId', { ruleId: parsed.data.ruleId }) },
        },
        { status: 409 },
      )
    }
    logger.error('Failed to persist new rule', { err: error })
    return NextResponse.json(
      { error: t('business_rules.errors.createFailed') },
      { status: 500 },
    )
  }

  return NextResponse.json({ id: rule.id }, { status: 201 })
}

export async function PUT(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  if (!auth.tenantId || !auth.orgId) {
    return NextResponse.json({ error: 'Tenant and organization context required' }, { status: 400 })
  }
  const tenantId = auth.tenantId
  const organizationId = auth.orgId

  const container = await createRequestContainer()
  const em = container.resolve('em') as EntityManager
  const cache = resolveBusinessRuleDiscoveryCache(container.resolve)

  let body: any
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  if (!body.id) {
    return NextResponse.json({ error: 'Rule id is required' }, { status: 400 })
  }

  const payload = { ...body }
  delete (payload as Record<string, unknown>).tenantId
  delete (payload as Record<string, unknown>).organizationId
  delete (payload as Record<string, unknown>).createdBy

  const { t } = await resolveTranslations()
  const schema = createLocalizedUpdateBusinessRuleSchema(t)
  const parsed = schema.safeParse(payload)
  if (!parsed.success) {
    const errors = parsed.error.issues.map(e => `${e.path.join('.')}: ${e.message}`)
    return NextResponse.json({ error: `Validation failed: ${errors.join(', ')}` }, { status: 400 })
  }

  const rule = await em.findOne(BusinessRule, {
    id: parsed.data.id,
    tenantId,
    organizationId,
    deletedAt: null,
  })

  if (!rule) {
    return NextResponse.json({ error: 'Rule not found' }, { status: 404 })
  }

  const touchesOpenMercatoCall = hasOpenMercatoCallAction(parsed.data.successActions)
    || hasOpenMercatoCallAction(parsed.data.failureActions)
    || hasOpenMercatoCallAction(rule.successActions)
    || hasOpenMercatoCallAction(rule.failureActions)
  if (touchesOpenMercatoCall) {
    const accessError = await requireOpenMercatoCallConfiguratorAccess(container, auth)
    if (accessError) return accessError
  }

  const patchesEffectiveWindow = parsed.data.effectiveFrom !== undefined || parsed.data.effectiveTo !== undefined
  if (patchesEffectiveWindow && isEffectiveDateRangeInverted(
    parsed.data.effectiveFrom !== undefined ? parsed.data.effectiveFrom : rule.effectiveFrom,
    parsed.data.effectiveTo !== undefined ? parsed.data.effectiveTo : rule.effectiveTo,
  )) {
    const details = `effectiveTo: ${t('business_rules.rules.form.errors.effectiveToBeforeFrom')}`
    return NextResponse.json({ error: t('business_rules.errors.validationFailedWithDetails', { details }) }, { status: 400 })
  }

  const validationOptions = buildOpenMercatoCallValidationOptions(container, auth, t)
  const storedActionOptions = { ...validationOptions, grantCeilingOnly: true }
  const validationScope = { tenantId, organizationId }
  const actionErrors = isDisableOnlyUpdate(parsed.data, rule) ? [] : [
    ...(parsed.data.successActions !== undefined
      ? await validateOpenMercatoCallActions(em as EntityManager, parsed.data.successActions, validationScope, undefined, validationOptions)
      : await validateOpenMercatoCallActions(em as EntityManager, rule.successActions, validationScope, undefined, storedActionOptions)),
    ...(parsed.data.failureActions !== undefined
      ? await validateOpenMercatoCallActions(em as EntityManager, parsed.data.failureActions, validationScope, undefined, validationOptions)
      : await validateOpenMercatoCallActions(em as EntityManager, rule.failureActions, validationScope, undefined, storedActionOptions)),
  ]
  if (actionErrors.length > 0) {
    return openMercatoCallValidationError(actionErrors, t)
  }

  try {
    await enforceCommandOptimisticLockWithGuards(container, {
      resourceKind: 'business_rules.rule',
      resourceId: rule.id,
      current: rule.updatedAt ?? null,
      request: req,
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    throw err
  }

  em.assign(rule, parsed.data)
  rule.updatedBy = auth.sub ?? null

  try {
    await em.persist(rule).flush()
    await invalidateBusinessRuleDiscoveryCache(cache, rule.tenantId, rule.organizationId)
  } catch (error) {
    logger.error('Failed to persist rule update', { err: error })
    return NextResponse.json(
      { error: t('business_rules.errors.updateFailed') },
      { status: 500 },
    )
  }

  return NextResponse.json({ ok: true })
}

export async function DELETE(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const url = new URL(req.url)
  const id = url.searchParams.get('id')

  if (!id) {
    return NextResponse.json({ error: 'Rule id is required' }, { status: 400 })
  }

  const container = await createRequestContainer()
  const em = container.resolve('em') as EntityManager
  const cache = resolveBusinessRuleDiscoveryCache(container.resolve)

  const rule = await em.findOne(BusinessRule, {
    id,
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
    deletedAt: null,
  })

  if (!rule) {
    return NextResponse.json({ error: 'Rule not found' }, { status: 404 })
  }

  try {
    await enforceCommandOptimisticLockWithGuards(container, {
      resourceKind: 'business_rules.rule',
      resourceId: rule.id,
      current: rule.updatedAt ?? null,
      request: req,
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    throw err
  }

  rule.deletedAt = new Date()
  await em.persist(rule).flush()
  await invalidateBusinessRuleDiscoveryCache(cache, rule.tenantId, rule.organizationId)

  return NextResponse.json({ ok: true })
=======
export async function POST(req: Request, ctx?: BusinessRulesRouteContext) {
  return runBusinessRuleWrite(req, 'business_rules.rule.create', undefined, ctx)
}

export async function PUT(req: Request, ctx?: BusinessRulesRouteContext) {
  return runBusinessRuleWrite(req, 'business_rules.rule.update', undefined, ctx)
}

export async function DELETE(req: Request, ctx?: BusinessRulesRouteContext) {
  return runBusinessRuleWrite(req, 'business_rules.rule.delete', undefined, ctx)
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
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
<<<<<<< HEAD
        { status: 409, description: 'A rule with this Rule ID already exists for the tenant', schema: errorResponseSchema },
=======
        { status: 409, description: 'The Rule ID is active in this organization or reserved by a legacy tenant-wide constraint', schema: conflictErrorResponseSchema },
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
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
<<<<<<< HEAD
=======
        { status: 409, description: 'The Rule ID is active in this organization or reserved by a legacy tenant-wide constraint', schema: conflictErrorResponseSchema },
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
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

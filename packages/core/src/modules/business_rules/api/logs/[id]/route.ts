import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { RuleExecutionLog } from '../../../data/entities'
import type { EntityManager } from '@mikro-orm/postgresql'
import { executionResultSchema } from '../../../data/validators'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveDetailTenantScope } from '@open-mercato/shared/lib/crud/detailTenantScope'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { extractLogEventType } from '../../../lib/execution-log'

const paramsSchema = z.object({
  id: z.string().regex(/^\d+$/, 'Invalid log id'),
})

const logDetailSchema = z.object({
  id: z.string(),
  rule: z.object({
    id: z.string().uuid(),
    ruleId: z.string(),
    ruleName: z.string(),
    ruleType: z.string(),
    entityType: z.string(),
  }),
  entityId: z.string().uuid(),
  entityType: z.string(),
  eventType: z.string().nullable().optional(),
  executionResult: executionResultSchema,
  inputContext: z.any().nullable(),
  outputContext: z.any().nullable(),
  errorMessage: z.string().nullable(),
  executionTimeMs: z.number(),
  executedAt: z.string(),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid().nullable(),
  executedBy: z.string().nullable(),
})

const errorResponseSchema = z.object({
  error: z.string(),
})

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['business_rules.view_logs'] },
}

export const metadata = routeMetadata

export async function GET(_req: Request, ctx: { params?: { id?: string } }) {
  const auth = await getAuthFromRequest(_req)
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const parse = paramsSchema.safeParse({ id: ctx.params?.id })
  if (!parse.success) {
    return NextResponse.json({ error: 'Invalid log id' }, { status: 400 })
  }

  const container = await createRequestContainer()
  const em = container.resolve('em') as EntityManager

  const baseFilters: Record<string, any> = {
    id: parse.data.id,
  }

  if (auth.orgId) {
    baseFilters.organizationId = auth.orgId
  }

  const tenantScope = resolveDetailTenantScope(baseFilters, auth)
  if (!tenantScope.allowed) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('business_rules.logs.errors.entryNotFound', 'Log entry not found') },
      { status: 404 },
    )
  }

  if (!auth.orgId) {
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: _req })
    Object.assign(tenantScope.where, resolveOrganizationScopeFilter(scope, auth).where)
  }

  const log = await findOneWithDecryption(
    em,
    RuleExecutionLog,
    tenantScope.where,
    {
      populate: ['rule'],
    },
    { tenantId: tenantScope.tenantId, organizationId: auth.orgId ?? null },
  )

  if (!log) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('business_rules.logs.errors.entryNotFound', 'Log entry not found') },
      { status: 404 },
    )
  }

  const response = {
    id: String(log.id),
    rule: {
      id: log.rule.id,
      ruleId: log.rule.ruleId,
      ruleName: log.rule.ruleName,
      ruleType: log.rule.ruleType,
      entityType: log.rule.entityType,
    },
    entityId: log.entityId,
    entityType: log.entityType,
    eventType: extractLogEventType(log.inputContext),
    executionResult: log.executionResult,
    inputContext: log.inputContext ?? null,
    outputContext: log.outputContext ?? null,
    errorMessage: log.errorMessage ?? null,
    executionTimeMs: log.executionTimeMs,
    executedAt: log.executedAt.toISOString(),
    tenantId: log.tenantId,
    organizationId: log.organizationId ?? null,
    executedBy: log.executedBy ?? null,
  }

  return NextResponse.json(response)
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Business Rules',
  summary: 'Rule execution log detail',
  methods: {
    GET: {
      summary: 'Get execution log detail',
      description: 'Returns detailed information about a specific rule execution, including full context and results.',
      responses: [
        { status: 200, description: 'Log entry details', schema: logDetailSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid log id', schema: errorResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorResponseSchema },
        { status: 404, description: 'Log entry not found', schema: errorResponseSchema },
      ],
    },
  },
}

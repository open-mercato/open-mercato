import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { RuleExecutionLog } from '../../../data/entities'
import type { EntityManager } from '@mikro-orm/postgresql'
import { executionResultSchema } from '../../../data/validators'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
<<<<<<< HEAD
=======
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
import { extractLogEventType } from '../../../lib/execution-log'
import {
  resolveBusinessRulesDetailScope,
  resolveRequestAuth,
  type BusinessRulesRouteContext,
} from '../../scope'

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
  entityId: z.string().min(1).max(255),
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

export async function GET(req: Request, ctx: BusinessRulesRouteContext<{ id?: string }>) {
  const auth = await resolveRequestAuth(req, ctx)
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const parse = paramsSchema.safeParse({ id: ctx.params?.id })
  if (!parse.success) {
    return NextResponse.json({ error: 'Invalid log id' }, { status: 400 })
  }

  const container = await createRequestContainer()
  const resolvedScope = await resolveBusinessRulesDetailScope({
    container,
    auth,
    request: req,
    baseWhere: {
      id: parse.data.id,
    },
    notFoundKey: 'business_rules.logs.errors.entryNotFound',
    notFoundFallback: 'Log entry not found',
  })
  if (!resolvedScope.ok) return resolvedScope.response

  const em = container.resolve('em') as EntityManager
<<<<<<< HEAD

  const filters: Record<string, any> = {
    id: parse.data.id,
    tenantId: auth.tenantId,
  }

  // Organization filter is optional for logs (can be null)
  if (auth.orgId) {
    filters.organizationId = auth.orgId
  }

  const log = await findOneWithDecryption(
    em,
    RuleExecutionLog,
    filters,
    {
      populate: ['rule'],
    },
    { tenantId: auth.tenantId ?? null, organizationId: auth.orgId ?? null },
=======
  const log = await findOneWithDecryption(
    em,
    RuleExecutionLog,
    resolvedScope.where,
    {
      populate: ['rule'],
    },
    { tenantId: resolvedScope.tenantId, organizationId: resolvedScope.decryptOrganizationId },
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
  )

  if (!log) {
    return NextResponse.json({ error: 'Log entry not found' }, { status: 404 })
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

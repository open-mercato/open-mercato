import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { EntityManager } from '@mikro-orm/postgresql'
import { ruleEngineContextSchema } from '../../data/validators'
import * as ruleEngine from '../../lib/rule-engine'
import {
  resolveBusinessRulesSingleOrgScope,
  resolveRequestAuth,
  type BusinessRulesRouteContext,
} from '../scope'

const executeRequestSchema = z.object({
  entityType: z.string().min(1, 'entityType is required'),
  entityId: z.string().optional(),
  eventType: z.string().optional(),
  data: z.any(),
  dryRun: z.boolean().optional().default(false),
  skipActions: z.boolean().optional(),
})

const executeResponseSchema = z.object({
  allowed: z.boolean(),
  executedRules: z.array(z.object({
    ruleId: z.string(),
    ruleName: z.string(),
    conditionResult: z.boolean(),
    executionTime: z.number(),
    error: z.string().optional(),
  })),
  totalExecutionTime: z.number(),
  errors: z.array(z.string()).optional(),
})

const errorResponseSchema = z.object({
  error: z.string(),
})

const routeMetadata = {
  POST: { requireAuth: true, requireFeatures: ['business_rules.execute'] },
}

export const metadata = routeMetadata

export async function POST(req: Request, ctx?: BusinessRulesRouteContext) {
  const auth = await resolveRequestAuth(req, ctx)
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  let body: any
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const parsed = executeRequestSchema.safeParse(body)
  if (!parsed.success) {
    const errors = parsed.error.issues.map(e => `${e.path.join('.')}: ${e.message}`)
    return NextResponse.json({ error: `Validation failed: ${errors.join(', ')}` }, { status: 400 })
  }

  const container = await createRequestContainer()
  const resolvedScope = await resolveBusinessRulesSingleOrgScope({
    container,
    auth,
    request: req,
  })
  if (!resolvedScope.ok) return resolvedScope.response

  const em = container.resolve('em') as EntityManager
  const cache = ruleEngine.resolveBusinessRuleDiscoveryCache(container.resolve)
  const rbacService = ruleEngine.resolveBusinessRuleRbacService(container.resolve)
  const eventBus = ruleEngine.resolveBusinessRuleEventBus(container.resolve)

  const { entityType, entityId, eventType, data, dryRun, skipActions } = parsed.data

  const context: ruleEngine.RuleEngineContext = {
    entityType,
    entityId,
    eventType,
    data,
    user: {
      id: auth.sub,
      email: auth.email,
      role: (auth.role as string) ?? undefined,
    },
    tenantId: resolvedScope.tenantId,
    organizationId: resolvedScope.organizationId,
    executedBy: auth.sub ?? auth.email ?? undefined,
    dryRun,
    skipActions: dryRun ? true : (skipActions ?? false),
  }

  const validation = ruleEngineContextSchema.safeParse(context)
  if (!validation.success) {
    const errors = validation.error.issues.map(e => `${e.path.join('.')}: ${e.message}`)
    return NextResponse.json({ error: `Invalid execution context: ${errors.join(', ')}` }, { status: 400 })
  }

  try {
    const result = await ruleEngine.executeRules(em, context, { eventBus, cache, rbacService })

    const response = {
      allowed: result.allowed,
      executedRules: result.executedRules.map(r => ({
        ruleId: r.rule.ruleId,
        ruleName: r.rule.ruleName,
        ruleType: r.rule.ruleType,
        conditionResult: r.conditionResult,
        actionsExecuted: r.actionsExecuted ? {
          success: r.actionsExecuted.success,
          results: r.actionsExecuted.results.map(ar => ({
            type: ar.action.type,
            success: ar.success,
            error: ar.error,
          })),
        } : null,
        executionTime: r.executionTime,
        error: r.error,
        logId: r.logId ? String(r.logId) : undefined,
      })),
      totalExecutionTime: result.totalExecutionTime,
      errors: result.errors,
      logIds: result.logIds?.map((entry) => String(entry)),
    }

    return NextResponse.json(response, { status: 200 })
  } catch (error) {
    return toRouteErrorResponse(error, {
      request: req,
      module: 'business_rules',
      code: 'business_rules.execute_rules_failed',
    })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Business Rules',
  summary: 'Execute business rules',
  methods: {
    POST: {
      summary: 'Execute rules for given context',
      description: 'Manually executes applicable business rules for the specified entity type, event, and data. Supports dry-run mode to test rules without executing actions.',
      requestBody: {
        contentType: 'application/json',
        schema: executeRequestSchema,
      },
      responses: [
        {
          status: 200,
          description: 'Rules executed successfully',
          schema: executeResponseSchema,
        },
      ],
      errors: [
        { status: 400, description: 'Invalid request payload', schema: errorResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorResponseSchema },
        { status: 500, description: 'Execution error', schema: errorResponseSchema },
      ],
    },
  },
}

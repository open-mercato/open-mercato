import { reportAiAssistantError } from '../../../lib/report-ai-assistant-error'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAiRequestAuth, getAiRequestContainer } from '../../request-scope'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { hasRequiredFeatures } from '../../../lib/auth'
import { toInteger, toIsoString } from '../../../lib/usage-serialization'

const logger = createLogger('ai_assistant')

const REQUIRED_FEATURE = 'ai_assistant.settings.manage'

const MAX_PAGE_SIZE = 100

const querySchema = z.object({
  from: z.iso.date(),
  to: z.iso.date(),
  agentId: z.string().min(1).max(256).optional(),
  limit: z
    .string()
    .optional()
    .transform((val) => (val !== undefined ? parseInt(val, 10) : MAX_PAGE_SIZE))
    .refine((val) => !isNaN(val) && val > 0 && val <= MAX_PAGE_SIZE, {
      message: `limit must be between 1 and ${MAX_PAGE_SIZE}`,
    }),
  offset: z
    .string()
    .optional()
    .transform((val) => (val !== undefined ? parseInt(val, 10) : 0))
    .refine((val) => !isNaN(val) && val >= 0, { message: 'offset must be a non-negative integer' }),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'AI Assistant',
  summary: 'Per-session token usage totals',
  methods: {
    GET: {
      operationId: 'aiAssistantUsageSessions',
      summary: 'List per-session token usage totals for a date window.',
      description:
        'Returns aggregated token-usage data grouped by `session_id` from `ai_token_usage_events` ' +
        'for the given date window. Tenant-scoped. Optionally filtered by `agentId`. ' +
        'Paginated via `limit` / `offset`. Requires `ai_assistant.settings.manage`.',
      query: querySchema,
      responses: [
        {
          status: 200,
          description: 'Array of session-level usage summaries plus pagination metadata.',
          mediaType: 'application/json',
        },
      ],
      errors: [
        { status: 400, description: 'Invalid query parameters.' },
        { status: 401, description: 'Unauthenticated caller.' },
        { status: 403, description: 'Caller lacks `ai_assistant.settings.manage`.' },
        { status: 500, description: 'Internal failure.' },
      ],
    },
  },
}

export const metadata = {
  path: '/ai_assistant/usage/sessions',
  GET: { requireAuth: true, requireFeatures: [REQUIRED_FEATURE] },
}

function jsonError(status: number, message: string, code: string, extra?: Record<string, unknown>): NextResponse {
  return NextResponse.json({ error: message, code, ...(extra ?? {}) }, { status })
}

export async function GET(req: NextRequest): Promise<Response> {
  const auth = await getAiRequestAuth(req, true)
  if (!auth) {
    return jsonError(401, 'Unauthorized', 'unauthenticated')
  }

  const { searchParams } = new URL(req.url)
  const rawQuery = {
    from: searchParams.get('from') ?? undefined,
    to: searchParams.get('to') ?? undefined,
    agentId: searchParams.get('agentId') ?? undefined,
    limit: searchParams.get('limit') ?? undefined,
    offset: searchParams.get('offset') ?? undefined,
  }

  const queryResult = querySchema.safeParse(rawQuery)
  if (!queryResult.success) {
    return jsonError(400, 'Invalid query parameters.', 'validation_error', {
      issues: queryResult.error.issues,
    })
  }

  const { from, to, agentId, limit, offset } = queryResult.data

  try {
    const container = await getAiRequestContainer(req)
    const rbacService = container.resolve<RbacService>('rbacService')
    const acl = await rbacService.loadAcl(auth.sub, {
      tenantId: auth.tenantId,
      organizationId: auth.orgId,
    })

    if (!hasRequiredFeatures([REQUIRED_FEATURE], acl.features, acl.isSuperAdmin, rbacService)) {
      return jsonError(403, `Caller lacks required feature "${REQUIRED_FEATURE}".`, 'forbidden')
    }

    if (!auth.tenantId || auth.filterIds?.length === 0) {
      return NextResponse.json({ sessions: [], total: 0, limit, offset })
    }

    const em = container.resolve<EntityManager>('em')
    const connection = em.getConnection()

    const params: unknown[] = [auth.tenantId, from, to]
    let agentFilter = ''
    if (agentId) {
      agentFilter = 'and agent_id = ?'
      params.push(agentId)
    }

    if (auth.filterIds) {
      // MikroORM expands array values as a list, not a PostgreSQL array literal.
      const placeholders = auth.filterIds.map(() => '?').join(', ')
      agentFilter += ` and organization_id in (${placeholders})`
      params.push(...auth.filterIds)
    }

    const countParams = [...params]
    const countSql = `
      select count(distinct (session_id, agent_id, module_id, user_id))::bigint as total
      from ai_token_usage_events
      where tenant_id = ?
        and created_at >= (?::date at time zone 'UTC')
        and created_at < ((?::date + interval '1 day') at time zone 'UTC')
        ${agentFilter}
    `
    const countRows = await connection.execute(countSql, countParams, 'all')
    const totalRaw = Array.isArray(countRows) && countRows.length > 0
      ? (countRows[0] as Record<string, unknown>).total
      : '0'
    const total = toInteger(totalRaw)

    params.push(limit, offset)
    const dataSql = `
      select
        session_id,
        agent_id,
        module_id,
        user_id,
        min(created_at) as started_at,
        max(created_at) as last_event_at,
        count(*)::bigint as step_count,
        count(distinct turn_id)::bigint as turn_count,
        sum(input_tokens)::bigint as input_tokens,
        sum(output_tokens)::bigint as output_tokens,
        sum(coalesce(cached_input_tokens, 0))::bigint as cached_input_tokens,
        sum(coalesce(reasoning_tokens, 0))::bigint as reasoning_tokens
      from ai_token_usage_events
      where tenant_id = ?
        and created_at >= (?::date at time zone 'UTC')
        and created_at < ((?::date + interval '1 day') at time zone 'UTC')
        ${agentFilter}
      group by session_id, agent_id, module_id, user_id
      order by started_at desc
      limit ? offset ?
    `
    const dataRows = await connection.execute(dataSql, params, 'all')

    const sessions = Array.isArray(dataRows)
      ? (dataRows as Array<Record<string, unknown>>).map((row) => ({
          sessionId: row.session_id as string,
          agentId: row.agent_id as string,
          moduleId: row.module_id as string,
          userId: row.user_id as string,
          startedAt: toIsoString(row.started_at),
          lastEventAt: toIsoString(row.last_event_at),
          stepCount: toInteger(row.step_count),
          turnCount: toInteger(row.turn_count),
          inputTokens: toInteger(row.input_tokens),
          outputTokens: toInteger(row.output_tokens),
          cachedInputTokens: toInteger(row.cached_input_tokens),
          reasoningTokens: toInteger(row.reasoning_tokens),
        }))
      : []

    return NextResponse.json({ sessions, total, limit, offset })
  } catch (error) {
    reportAiAssistantError(error, 'ai_assistant.usage_sessions_get_failed')
    logger.error('AI Usage Sessions — GET error', { err: error })
    return jsonError(500, 'Failed to fetch session usage data.', 'internal_error')
  }
}

import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import {
  agentDefinitionCreateSchema,
  agentDefinitionListQuerySchema,
} from '../../data/validators'
import {
  CREATE_AGENT_DEFINITION_COMMAND_ID,
  type CreateAgentDefinitionCommandInput,
  type CreateAgentDefinitionResult,
} from '../../commands/agentDefinitions'
import {
  AGENT_DEFINITION_RESOURCE_KIND,
  AGENTS_AUTHOR_FEATURE,
  type AgentDefinitionSummary,
} from '../../lib/authoring/agentDefinitionValidation'
import { CUSTOM_AGENT_ID_PREFIX } from '../../lib/sdk/agentDefinitionSource'
import {
  agentDefErrorSchema,
  agentDefinitionErrorResponse,
  agentDefinitionValidationErrorResponse,
  agentDefinitionRecordSchema,
  agentDefinitionSummarySchema,
  buildAgentDefinitionCommandContext,
  resolveAgentDefinitionRequestScope,
  type AgentDefHandlerContext,
} from './helpers'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: [AGENTS_AUTHOR_FEATURE] },
  POST: { requireAuth: true, requireFeatures: [AGENTS_AUTHOR_FEATURE] },
}

type AgentDefinitionSummaryRow = Omit<AgentDefinitionSummary, 'updatedAt'> & {
  updatedAt: Date | string
}

const SUMMARY_QUERY = `
  with scoped_versions as (
    select agent_id, slug, version, lifecycle, label, description, agent_type, result_kind, updated_at
    from agent_definitions
    where tenant_id = ? and organization_id = ? and deleted_at is null
  ), families as (
    select agent_id,
      max(version) filter (where lifecycle = 'published') as published_version,
      max(version) filter (where lifecycle = 'draft') as draft_version,
      max(updated_at) as updated_at
    from scoped_versions
    group by agent_id
  ), primary_versions as (
    select distinct on (agent_id) agent_id, slug, label, description, agent_type, result_kind
    from scoped_versions
    order by agent_id, case lifecycle when 'draft' then 0 when 'published' then 1 else 2 end, version desc
  ), summaries as (
    select primary_versions.agent_id as "agentId", primary_versions.slug,
      primary_versions.label, primary_versions.description,
      primary_versions.agent_type as "agentType", primary_versions.result_kind as "resultKind",
      families.published_version as "publishedVersion", families.draft_version as "draftVersion",
      case
        when families.published_version is not null and families.draft_version is not null then 'published_with_draft'
        when families.published_version is not null then 'published'
        when families.draft_version is not null then 'draft'
        else 'archived'
      end as status,
      families.updated_at as "updatedAt"
    from families
    join primary_versions on primary_versions.agent_id = families.agent_id
  )
`

export async function GET(req: Request, ctx: AgentDefHandlerContext = {}) {
  const resolved = await resolveAgentDefinitionRequestScope(req, ctx)
  if (!resolved.ok) return resolved.response

  const url = new URL(req.url)
  const parsedQuery = agentDefinitionListQuerySchema.safeParse({
    page: url.searchParams.get('page') ?? undefined,
    pageSize: url.searchParams.get('pageSize') ?? undefined,
    lifecycle: url.searchParams.get('lifecycle') ?? undefined,
    search: url.searchParams.get('search') ?? undefined,
  })
  if (!parsedQuery.success) {
    return agentDefinitionValidationErrorResponse(parsedQuery.error, 'Invalid query parameters')
  }

  const { page, pageSize, lifecycle, search } = parsedQuery.data
  const em = (resolved.container.resolve('em') as EntityManager).fork()
  const conditions: string[] = []
  const bindings: unknown[] = [resolved.tenantId, resolved.organizationId]
  if (lifecycle === 'draft') {
    conditions.push('"draftVersion" is not null')
  } else if (lifecycle === 'published') {
    conditions.push('"publishedVersion" is not null')
  } else if (lifecycle === 'archived') {
    conditions.push("status = 'archived'")
  }
  if (search) {
    conditions.push(`(
      strpos(lower("agentId"), lower(?)) > 0 or strpos(lower(slug), lower(?)) > 0
      or strpos(lower(label), lower(?)) > 0 or strpos(lower(description), lower(?)) > 0
    )`)
    bindings.push(search, search, search, search)
  }
  const where = conditions.length > 0 ? `where ${conditions.join(' and ')}` : ''
  const connection = em.getConnection()
  const [counts, rows] = await Promise.all([
    connection.execute<Array<{ total: string | number }>>(
      `${SUMMARY_QUERY} select count(*) as total from summaries ${where}`,
      bindings,
    ),
    connection.execute<AgentDefinitionSummaryRow[]>(
      `${SUMMARY_QUERY} select * from summaries ${where}
       order by "updatedAt" desc, "agentId" asc limit ? offset ?`,
      [...bindings, pageSize, (page - 1) * pageSize],
    ),
  ])
  const total = Number(counts[0]?.total ?? 0)
  const items = rows.map((row) => ({
    ...row,
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : new Date(row.updatedAt).toISOString(),
  }))

  return NextResponse.json({ items, total, page, pageSize })
}

export async function POST(req: Request, ctx: AgentDefHandlerContext = {}) {
  const resolved = await resolveAgentDefinitionRequestScope(req, ctx)
  if (!resolved.ok) return resolved.response

  const body = await readJsonSafe<unknown>(req, {})
  const parsed = agentDefinitionCreateSchema.safeParse(body)
  if (!parsed.success) {
    return agentDefinitionValidationErrorResponse(parsed.error)
  }

  const guardResult = await runRouteMutationGuards({
    container: resolved.container,
    req,
    auth: {
      tenantId: resolved.tenantId,
      organizationId: resolved.organizationId,
      userId: resolved.auth.sub,
    },
    input: {
      resourceKind: AGENT_DEFINITION_RESOURCE_KIND,
      resourceId: `${CUSTOM_AGENT_ID_PREFIX}${parsed.data.slug}`,
      operation: 'create',
      mutationPayload: parsed.data as Record<string, unknown>,
    },
    legacyOperation: 'create',
  })
  if (!guardResult.ok) return guardResult.response

  const finalParsed = guardResult.modifiedPayload
    ? agentDefinitionCreateSchema.safeParse(guardResult.modifiedPayload)
    : parsed
  if (!finalParsed.success) {
    return agentDefinitionValidationErrorResponse(finalParsed.error)
  }

  try {
    const commandBus = resolved.container.resolve('commandBus') as CommandBus
    const commandInput: CreateAgentDefinitionCommandInput = {
      ...finalParsed.data,
      tenantId: resolved.tenantId,
      organizationId: resolved.organizationId,
    }
    const { result } = await commandBus.execute<CreateAgentDefinitionCommandInput, CreateAgentDefinitionResult>(
      CREATE_AGENT_DEFINITION_COMMAND_ID,
      {
        input: commandInput,
        ctx: buildAgentDefinitionCommandContext(resolved, req),
      },
    )
    await guardResult.runAfterSuccess()
    return NextResponse.json({ item: result.item }, { status: 201 })
  } catch (err) {
    return agentDefinitionErrorResponse(err)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'List and create UI-defined agent definitions',
  methods: {
    GET: {
      summary: 'List UI-defined agent definitions in the selected organization',
      query: agentDefinitionListQuerySchema,
      responses: [
        {
          status: 200,
          description: 'Grouped agent definition summaries',
          schema: z.object({
            items: z.array(agentDefinitionSummarySchema),
            total: z.number().int(),
            page: z.number().int(),
            pageSize: z.number().int(),
          }),
        },
      ],
      errors: [
        { status: 400, description: 'Single organization selection required (`organization_scope_required`)', schema: agentDefErrorSchema },
        { status: 401, description: 'Unauthorized', schema: agentDefErrorSchema },
        { status: 403, description: 'Missing agent_orchestrator.agents.author', schema: agentDefErrorSchema },
      ],
    },
    POST: {
      summary: 'Create a new UI-defined agent draft',
      requestBody: {
        contentType: 'application/json',
        schema: agentDefinitionCreateSchema,
      },
      responses: [
        {
          status: 201,
          description: 'Created draft definition',
          schema: z.object({ item: agentDefinitionRecordSchema }),
        },
      ],
      errors: [
        { status: 400, description: 'Organization scope required or provider/model not allowlisted', schema: agentDefErrorSchema },
        { status: 401, description: 'Unauthorized', schema: agentDefErrorSchema },
        { status: 403, description: 'Missing author feature or tool/feature ACL escalation', schema: agentDefErrorSchema },
        { status: 409, description: 'Slug already exists in organization (`agent_definition_slug_exists`)', schema: agentDefErrorSchema },
        { status: 422, description: 'Schema, proposal envelope, tool, skill, or validation failure', schema: agentDefErrorSchema },
        { status: 503, description: 'Action vocabulary unavailable', schema: agentDefErrorSchema },
      ],
    },
  },
}

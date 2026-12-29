import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { AgentDefinition } from '../../data/entities'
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

const LIST_PROJECTION_FIELDS = [
  'id',
  'agentId',
  'slug',
  'version',
  'lifecycle',
  'label',
  'description',
  'agentType',
  'resultKind',
  'updatedAt',
] as const

type ProjectedListRow = Pick<AgentDefinition, (typeof LIST_PROJECTION_FIELDS)[number]>

function groupRowsIntoSummaries(rows: readonly ProjectedListRow[]): AgentDefinitionSummary[] {
  const byAgent = new Map<string, ProjectedListRow[]>()
  for (const row of rows) {
    const list = byAgent.get(row.agentId) ?? []
    list.push(row)
    byAgent.set(row.agentId, list)
  }

  const summaries: AgentDefinitionSummary[] = []
  for (const [agentId, group] of byAgent.entries()) {
    const published = group.find((r) => r.lifecycle === 'published') ?? null
    const draft = group.find((r) => r.lifecycle === 'draft') ?? null
    const latestArchived = group
      .filter((r) => r.lifecycle === 'archived')
      .sort((a, b) => b.version - a.version)[0] ?? null

    const primary = draft ?? published ?? latestArchived
    if (!primary) continue

    let status: AgentDefinitionSummary['status']
    if (published && draft) {
      status = 'published_with_draft'
    } else if (published) {
      status = 'published'
    } else if (draft) {
      status = 'draft'
    } else {
      status = 'archived'
    }

    let latestUpdatedMs = 0
    for (const r of group) {
      const ms = r.updatedAt instanceof Date ? r.updatedAt.getTime() : Date.parse(String(r.updatedAt))
      if (Number.isFinite(ms) && ms > latestUpdatedMs) latestUpdatedMs = ms
    }

    summaries.push({
      agentId,
      slug: primary.slug,
      label: primary.label,
      description: primary.description,
      agentType: primary.agentType,
      resultKind: primary.resultKind,
      publishedVersion: published ? published.version : null,
      draftVersion: draft ? draft.version : null,
      status,
      updatedAt: new Date(latestUpdatedMs).toISOString(),
    })
  }

  summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return summaries
}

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
    return NextResponse.json(
      { error: 'Invalid query parameters', code: 'validation_failed', fieldErrors: parsedQuery.error.flatten().fieldErrors },
      { status: 422 },
    )
  }

  const { page, pageSize, lifecycle, search } = parsedQuery.data
  const em = (resolved.container.resolve('em') as EntityManager).fork()
  const rows = await em.find(
    AgentDefinition,
    {
      tenantId: resolved.tenantId,
      organizationId: resolved.organizationId,
      deletedAt: null,
    },
    {
      fields: LIST_PROJECTION_FIELDS,
      orderBy: { updatedAt: 'desc' },
    },
  )

  let summaries = groupRowsIntoSummaries(rows)

  if (lifecycle) {
    summaries = summaries.filter((item) => {
      if (lifecycle === 'draft') return item.draftVersion !== null
      if (lifecycle === 'published') return item.publishedVersion !== null
      return item.status === 'archived'
    })
  }

  if (search && search.length > 0) {
    const needle = search.toLowerCase()
    summaries = summaries.filter(
      (item) =>
        item.agentId.toLowerCase().includes(needle) ||
        item.slug.toLowerCase().includes(needle) ||
        item.label.toLowerCase().includes(needle) ||
        item.description.toLowerCase().includes(needle),
    )
  }

  const total = summaries.length
  const start = (page - 1) * pageSize
  const items = summaries.slice(start, start + pageSize)

  return NextResponse.json({ items, total, page, pageSize })
}

export async function POST(req: Request, ctx: AgentDefHandlerContext = {}) {
  const resolved = await resolveAgentDefinitionRequestScope(req, ctx)
  if (!resolved.ok) return resolved.response

  const body = await readJsonSafe<unknown>(req, {})
  const parsed = agentDefinitionCreateSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Validation failed', code: 'validation_failed', fieldErrors: parsed.error.flatten().fieldErrors },
      { status: 422 },
    )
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
    return NextResponse.json(
      { error: 'Validation failed', code: 'validation_failed', fieldErrors: finalParsed.error.flatten().fieldErrors },
      { status: 422 },
    )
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

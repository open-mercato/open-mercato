import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { AgentDefinition } from '../../../data/entities'
import {
  agentDefinitionLifecycleSchema,
  agentDefinitionUpdateSchema,
} from '../../../data/validators'
import {
  DELETE_AGENT_DEFINITION_COMMAND_ID,
  UPDATE_AGENT_DEFINITION_COMMAND_ID,
  type DeleteAgentDefinitionCommandInput,
  type DeleteAgentDefinitionResult,
  type UpdateAgentDefinitionCommandInput,
  type UpdateAgentDefinitionResult,
} from '../../../commands/agentDefinitions'
import {
  AGENT_DEFINITION_RESOURCE_KIND,
  AGENTS_AUTHOR_FEATURE,
  assertOptimisticLockHeaderPresent,
  serializeAgentDefinitionRecord,
} from '../../../lib/authoring/agentDefinitionValidation'
import { isReservedCustomAgentId } from '../../../lib/sdk/agentDefinitionSource'
import {
  agentDefErrorSchema,
  agentDefinitionErrorResponse,
  agentDefinitionRecordSchema,
  buildAgentDefinitionCommandContext,
  resolveAgentDefinitionRequestScope,
  type AgentDefParamHandlerContext,
} from '../helpers'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: [AGENTS_AUTHOR_FEATURE] },
  PUT: { requireAuth: true, requireFeatures: [AGENTS_AUTHOR_FEATURE] },
  DELETE: { requireAuth: true, requireFeatures: [AGENTS_AUTHOR_FEATURE] },
}

const versionSummarySchema = z.object({
  version: z.number().int(),
  lifecycle: agentDefinitionLifecycleSchema,
  definitionHash: z.string(),
  publishedAt: z.string().nullable(),
  updatedAt: z.string(),
})

export async function GET(req: Request, ctx: AgentDefParamHandlerContext) {
  const resolved = await resolveAgentDefinitionRequestScope(req, ctx)
  if (!resolved.ok) return resolved.response

  const { agentId } = await ctx.params
  if (!isReservedCustomAgentId(agentId)) {
    return NextResponse.json({ error: 'Agent definition not found' }, { status: 404 })
  }

  const em = (resolved.container.resolve('em') as EntityManager).fork()
  const rows = await findWithDecryption(
    em,
    AgentDefinition,
    {
      tenantId: resolved.tenantId,
      organizationId: resolved.organizationId,
      agentId,
      deletedAt: null,
    },
    { orderBy: { version: 'desc' } },
    { tenantId: resolved.tenantId, organizationId: resolved.organizationId },
  )
  if (rows.length === 0) {
    return NextResponse.json({ error: 'Agent definition not found' }, { status: 404 })
  }

  const publishedRow = rows.find((r) => r.lifecycle === 'published') ?? null
  const draftRow = rows.find((r) => r.lifecycle === 'draft') ?? null
  const latestArchivedRow = rows.find((r) => r.lifecycle === 'archived') ?? null

  return NextResponse.json({
    agentId,
    published: publishedRow ? serializeAgentDefinitionRecord(publishedRow) : null,
    draft: draftRow ? serializeAgentDefinitionRecord(draftRow) : null,
    latestArchived: latestArchivedRow ? serializeAgentDefinitionRecord(latestArchivedRow) : null,
    versions: rows.map((row) => ({
      version: row.version,
      lifecycle: row.lifecycle,
      definitionHash: row.definitionHash,
      publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
      updatedAt: row.updatedAt.toISOString(),
    })),
  })
}

export async function PUT(req: Request, ctx: AgentDefParamHandlerContext) {
  const resolved = await resolveAgentDefinitionRequestScope(req, ctx)
  if (!resolved.ok) return resolved.response

  try {
    assertOptimisticLockHeaderPresent(req)
  } catch (err) {
    return agentDefinitionErrorResponse(err)
  }

  const { agentId } = await ctx.params
  if (!isReservedCustomAgentId(agentId)) {
    return NextResponse.json({ error: 'Agent definition not found' }, { status: 404 })
  }

  const body = await readJsonSafe<unknown>(req, {})
  const parsed = agentDefinitionUpdateSchema.safeParse(body)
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
      resourceId: agentId,
      operation: 'update',
      mutationPayload: parsed.data as Record<string, unknown>,
    },
    legacyOperation: 'update',
  })
  if (!guardResult.ok) return guardResult.response

  const finalParsed = guardResult.modifiedPayload
    ? agentDefinitionUpdateSchema.safeParse(guardResult.modifiedPayload)
    : parsed
  if (!finalParsed.success) {
    return NextResponse.json(
      { error: 'Validation failed', code: 'validation_failed', fieldErrors: finalParsed.error.flatten().fieldErrors },
      { status: 422 },
    )
  }

  try {
    const commandBus = resolved.container.resolve('commandBus') as CommandBus
    const commandInput: UpdateAgentDefinitionCommandInput = {
      ...finalParsed.data,
      agentId,
      tenantId: resolved.tenantId,
      organizationId: resolved.organizationId,
    }
    const { result } = await commandBus.execute<UpdateAgentDefinitionCommandInput, UpdateAgentDefinitionResult>(
      UPDATE_AGENT_DEFINITION_COMMAND_ID,
      {
        input: commandInput,
        ctx: buildAgentDefinitionCommandContext(resolved, req),
      },
    )
    await guardResult.runAfterSuccess()
    return NextResponse.json({ item: result.item, autoCreated: result.autoCreated })
  } catch (err) {
    return agentDefinitionErrorResponse(err)
  }
}

export async function DELETE(req: Request, ctx: AgentDefParamHandlerContext) {
  const resolved = await resolveAgentDefinitionRequestScope(req, ctx)
  if (!resolved.ok) return resolved.response

  try {
    assertOptimisticLockHeaderPresent(req)
  } catch (err) {
    return agentDefinitionErrorResponse(err)
  }

  const { agentId } = await ctx.params
  if (!isReservedCustomAgentId(agentId)) {
    return NextResponse.json({ error: 'Agent definition not found' }, { status: 404 })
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
      resourceId: agentId,
      operation: 'delete',
      mutationPayload: { agentId },
    },
    legacyOperation: 'delete',
  })
  if (!guardResult.ok) return guardResult.response

  try {
    const commandBus = resolved.container.resolve('commandBus') as CommandBus
    const commandInput: DeleteAgentDefinitionCommandInput = {
      agentId,
      tenantId: resolved.tenantId,
      organizationId: resolved.organizationId,
    }
    const { result } = await commandBus.execute<DeleteAgentDefinitionCommandInput, DeleteAgentDefinitionResult>(
      DELETE_AGENT_DEFINITION_COMMAND_ID,
      {
        input: commandInput,
        ctx: buildAgentDefinitionCommandContext(resolved, req),
      },
    )
    await guardResult.runAfterSuccess()
    return NextResponse.json({ deletedIds: result.deletedIds })
  } catch (err) {
    return agentDefinitionErrorResponse(err)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'Read, update, or delete a UI-defined agent definition',
  methods: {
    GET: {
      summary: 'Get published, draft, latest archived, and version history for a UI-defined agent',
      responses: [
        {
          status: 200,
          description: 'Grouped version details',
          schema: z.object({
            agentId: z.string(),
            published: agentDefinitionRecordSchema.nullable(),
            draft: agentDefinitionRecordSchema.nullable(),
            latestArchived: agentDefinitionRecordSchema.nullable(),
            versions: z.array(versionSummarySchema),
          }),
        },
      ],
      errors: [
        { status: 400, description: 'Single organization selection required', schema: agentDefErrorSchema },
        { status: 401, description: 'Unauthorized', schema: agentDefErrorSchema },
        { status: 403, description: 'Missing agent_orchestrator.agents.author', schema: agentDefErrorSchema },
        { status: 404, description: 'Agent definition not found in organization', schema: agentDefErrorSchema },
      ],
    },
    PUT: {
      summary: 'Update existing draft or auto-create Draft vN+1 from published/archived',
      requestBody: {
        contentType: 'application/json',
        schema: agentDefinitionUpdateSchema,
      },
      responses: [
        {
          status: 200,
          description: 'Updated or auto-created draft',
          schema: z.object({
            item: agentDefinitionRecordSchema,
            autoCreated: z.boolean(),
          }),
        },
      ],
      errors: [
        { status: 400, description: 'Organization scope required or provider/model not allowlisted', schema: agentDefErrorSchema },
        { status: 401, description: 'Unauthorized', schema: agentDefErrorSchema },
        { status: 403, description: 'Missing author feature or tool/feature ACL escalation', schema: agentDefErrorSchema },
        { status: 404, description: 'Agent definition not found', schema: agentDefErrorSchema },
        { status: 409, description: 'Optimistic lock conflict or concurrent draft creation conflict', schema: agentDefErrorSchema },
        { status: 422, description: 'Validation, proposal envelope, tool, or skill error', schema: agentDefErrorSchema },
        { status: 428, description: 'Missing or invalid optimistic lock header (`agent_definition_version_required`)', schema: agentDefErrorSchema },
        { status: 503, description: 'Action vocabulary unavailable', schema: agentDefErrorSchema },
      ],
    },
    DELETE: {
      summary: 'Discard active draft or delete archived versions of a UI-defined agent',
      responses: [
        {
          status: 200,
          description: 'Deleted row ids',
          schema: z.object({ deletedIds: z.array(z.string().uuid()) }),
        },
      ],
      errors: [
        { status: 400, description: 'Single organization selection required', schema: agentDefErrorSchema },
        { status: 401, description: 'Unauthorized', schema: agentDefErrorSchema },
        { status: 403, description: 'Missing agent_orchestrator.agents.author', schema: agentDefErrorSchema },
        { status: 404, description: 'Agent definition not found', schema: agentDefErrorSchema },
        { status: 409, description: 'Published agent must be archived first or optimistic lock conflict', schema: agentDefErrorSchema },
        { status: 428, description: 'Missing or invalid optimistic lock header (`agent_definition_version_required`)', schema: agentDefErrorSchema },
      ],
    },
  },
}

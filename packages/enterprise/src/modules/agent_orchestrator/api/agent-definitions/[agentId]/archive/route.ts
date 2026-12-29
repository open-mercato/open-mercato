import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { agentDefinitionArchiveSchema } from '../../../../data/validators'
import {
  ARCHIVE_AGENT_DEFINITION_COMMAND_ID,
  type ArchiveAgentDefinitionCommandInput,
  type ArchiveAgentDefinitionResult,
} from '../../../../commands/agentDefinitions'
import {
  AGENT_DEFINITION_RESOURCE_KIND,
  AGENTS_AUTHOR_FEATURE,
  assertOptimisticLockHeaderPresent,
} from '../../../../lib/authoring/agentDefinitionValidation'
import { isReservedCustomAgentId } from '../../../../lib/sdk/agentDefinitionSource'
import {
  agentDefErrorSchema,
  agentDefinitionErrorResponse,
  agentDefinitionValidationErrorResponse,
  buildAgentDefinitionCommandContext,
  resolveAgentDefinitionRequestScope,
  type AgentDefParamHandlerContext,
} from '../../helpers'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: [AGENTS_AUTHOR_FEATURE] },
}

export async function POST(req: Request, ctx: AgentDefParamHandlerContext) {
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
  const parsed = agentDefinitionArchiveSchema.safeParse(
    body && typeof body === 'object' && !Array.isArray(body) ? body : {},
  )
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
      resourceId: agentId,
      operation: 'update',
      mutationPayload: { agentId, action: 'archive', includeDraft: parsed.data.includeDraft },
    },
    legacyOperation: 'custom',
  })
  if (!guardResult.ok) return guardResult.response

  const finalParsed = agentDefinitionArchiveSchema.safeParse({
    ...parsed.data,
    ...guardResult.modifiedPayload,
  })
  if (!finalParsed.success) {
    return agentDefinitionValidationErrorResponse(finalParsed.error)
  }

  try {
    const commandBus = resolved.container.resolve('commandBus') as CommandBus
    const commandInput: ArchiveAgentDefinitionCommandInput = {
      agentId,
      includeDraft: finalParsed.data.includeDraft,
      tenantId: resolved.tenantId,
      organizationId: resolved.organizationId,
    }
    const { result } = await commandBus.execute<ArchiveAgentDefinitionCommandInput, ArchiveAgentDefinitionResult>(
      ARCHIVE_AGENT_DEFINITION_COMMAND_ID,
      {
        input: commandInput,
        ctx: buildAgentDefinitionCommandContext(resolved, req),
      },
    )
    await guardResult.runAfterSuccess()
    return NextResponse.json({ archivedVersions: result.archivedVersions })
  } catch (err) {
    return agentDefinitionErrorResponse(err)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'Archive the published version of a UI-defined agent',
  methods: {
    POST: {
      summary: 'Archive the published version (optionally archiving the active draft as well)',
      requestBody: {
        contentType: 'application/json',
        schema: agentDefinitionArchiveSchema,
      },
      responses: [
        {
          status: 200,
          description: 'Archived version numbers',
          schema: z.object({ archivedVersions: z.array(z.number().int()) }),
        },
      ],
      errors: [
        { status: 400, description: 'Single organization selection required', schema: agentDefErrorSchema },
        { status: 401, description: 'Unauthorized', schema: agentDefErrorSchema },
        { status: 403, description: 'Missing agent_orchestrator.agents.author', schema: agentDefErrorSchema },
        { status: 404, description: 'Agent definition not found', schema: agentDefErrorSchema },
        { status: 409, description: 'No published version, already archived, or optimistic lock conflict', schema: agentDefErrorSchema },
        { status: 428, description: 'Missing or invalid optimistic lock header (`agent_definition_version_required`)', schema: agentDefErrorSchema },
      ],
    },
  },
}

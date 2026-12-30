import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import {
  PUBLISH_AGENT_DEFINITION_COMMAND_ID,
  type PublishAgentDefinitionCommandInput,
  type PublishAgentDefinitionResult,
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
  agentDefinitionRecordSchema,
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
      mutationPayload: { agentId, action: 'publish' },
    },
    legacyOperation: 'custom',
  })
  if (!guardResult.ok) return guardResult.response

  try {
    const commandBus = resolved.container.resolve('commandBus') as CommandBus
    const commandInput: PublishAgentDefinitionCommandInput = {
      agentId,
      tenantId: resolved.tenantId,
      organizationId: resolved.organizationId,
    }
    const { result } = await commandBus.execute<PublishAgentDefinitionCommandInput, PublishAgentDefinitionResult>(
      PUBLISH_AGENT_DEFINITION_COMMAND_ID,
      {
        input: commandInput,
        ctx: buildAgentDefinitionCommandContext(resolved, req),
      },
    )
    await guardResult.runAfterSuccess()
    return NextResponse.json({
      item: result.item,
      archivedVersion: result.archivedVersion,
    })
  } catch (err) {
    return agentDefinitionErrorResponse(err)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'Publish the active draft of a UI-defined agent',
  methods: {
    POST: {
      summary: 'Promote active draft to published (archiving any prior published version)',
      responses: [
        {
          status: 200,
          description: 'Published agent definition',
          schema: z.object({
            item: agentDefinitionRecordSchema,
            archivedVersion: z.number().int().nullable(),
          }),
        },
      ],
      errors: [
        { status: 400, description: 'Organization scope required or provider/model not allowlisted', schema: agentDefErrorSchema },
        { status: 401, description: 'Unauthorized', schema: agentDefErrorSchema },
        { status: 403, description: 'Missing author feature or tool/feature ACL escalation', schema: agentDefErrorSchema },
        { status: 404, description: 'Agent definition not found', schema: agentDefErrorSchema },
        { status: 409, description: 'No draft exists (`agent_definition_no_draft`) or optimistic lock conflict', schema: agentDefErrorSchema },
        { status: 422, description: 'Compiler, proposal envelope, tool, or skill validation failure', schema: agentDefErrorSchema },
        { status: 428, description: 'Missing or invalid optimistic lock header (`agent_definition_version_required`)', schema: agentDefErrorSchema },
        { status: 503, description: 'Action vocabulary unavailable', schema: agentDefErrorSchema },
      ],
    },
  },
}

import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import {
  organizationScopeRequiredResponse,
} from '@open-mercato/shared/lib/auth/organizationScope'
import {
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { assertValidRequestOrganizationSelection } from '../../lib/requestOrganization'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  translateAuthoringFieldErrors,
  translateAuthoringValidationMessage,
} from '../../lib/authoring/validationMessages'
import {
  agentDefinitionAcceptedMediaTypeSchema,
  agentDefinitionAttachmentLimitsSchema,
  agentDefinitionLifecycleSchema,
  agentDefinitionResultKindSchema,
  agentFactSchema,
  agentTypeSchema,
} from '../../data/validators'

export type AgentDefHandlerContext = {
  auth?: AuthContext | null
}

export type AgentDefParamHandlerContext = {
  params: Promise<{ agentId: string }>
  auth?: AuthContext | null
}

export type ResolvedAgentDefRequestScope =
  | {
      ok: true
      auth: NonNullable<AuthContext>
      tenantId: string
      organizationId: string
      container: AppContainer
      scope: OrganizationScope
    }
  | {
      ok: false
      response: Response
    }

export async function resolveAgentDefinitionRequestScope(
  req: Request,
  ctx: AgentDefHandlerContext = {},
): Promise<ResolvedAgentDefRequestScope> {
  const auth = ctx.auth ?? null
  if (!auth) {
    return { ok: false, response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  }
  if (!auth.tenantId) {
    return { ok: false, response: NextResponse.json({ error: 'Tenant context required' }, { status: 400 }) }
  }

  const container = await createRequestContainer()
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  try {
    await assertValidRequestOrganizationSelection(scope, auth, req)
  } catch (err) {
    if (isCrudHttpError(err)) {
      return { ok: false, response: await crudHttpErrorResponse(err) }
    }
    throw err
  }
  const organizationId = scope?.selectedId ?? null
  if (!organizationId) {
    return { ok: false, response: organizationScopeRequiredResponse() }
  }

  return {
    ok: true,
    auth,
    tenantId: auth.tenantId,
    organizationId,
    container,
    scope,
  }
}

export function buildAgentDefinitionCommandContext(
  resolved: Extract<ResolvedAgentDefRequestScope, { ok: true }>,
  req: Request,
): CommandRuntimeContext {
  return {
    container: resolved.container,
    auth: resolved.auth,
    organizationScope: resolved.scope,
    selectedOrganizationId: resolved.organizationId,
    organizationIds: resolved.scope.filterIds ?? null,
    tenantId: resolved.tenantId,
    request: req,
  }
}

export async function agentDefinitionValidationErrorResponse(
  error: z.ZodError,
  topMessage: 'Validation failed' | 'Invalid query parameters' = 'Validation failed',
): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  return NextResponse.json(
    {
      error: translateAuthoringValidationMessage(topMessage, translate),
      code: 'validation_failed',
      fieldErrors: translateAuthoringFieldErrors(error.flatten().fieldErrors, translate),
    },
    { status: 422 },
  )
}

export async function agentDefinitionErrorResponse(err: unknown): Promise<NextResponse> {
  if (isCrudHttpError(err)) {
    return crudHttpErrorResponse(err)
  }
  const interceptorRejection = getCommandInterceptorHttpRejection(err)
  if (interceptorRejection) {
    return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
  }
  if (err instanceof z.ZodError) {
    return agentDefinitionValidationErrorResponse(err)
  }
  throw err
}

export const agentDefErrorSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
  fieldErrors: z.record(z.string(), z.array(z.string())).optional(),
})

export const agentDefinitionRecordSchema = z.object({
  id: z.string().uuid(),
  agentId: z.string(),
  slug: z.string(),
  version: z.number().int(),
  lifecycle: agentDefinitionLifecycleSchema,
  definitionHash: z.string(),
  label: z.string(),
  description: z.string(),
  agentType: agentTypeSchema,
  resultKind: agentDefinitionResultKindSchema,
  instructions: z.string(),
  tools: z.array(z.string()),
  skills: z.array(z.string()),
  allowedActions: z.array(z.string()).nullable(),
  facts: z.array(agentFactSchema).nullable(),
  outcomeSchema: z.record(z.string(), z.unknown()),
  defaultProvider: z.string().nullable(),
  defaultModel: z.string().nullable(),
  modelSettings: z.record(z.string(), z.unknown()).nullable(),
  maxSteps: z.number().int().nullable(),
  sampleInput: z.unknown().nullable(),
  requiredFeatures: z.array(z.string()),
  acceptedMediaTypes: z.array(agentDefinitionAcceptedMediaTypeSchema).nullable().optional(),
  attachmentLimits: agentDefinitionAttachmentLimitsSchema.nullable().optional(),
  publishedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const agentDefinitionSummarySchema = z.object({
  agentId: z.string(),
  slug: z.string(),
  label: z.string(),
  description: z.string(),
  agentType: agentTypeSchema,
  resultKind: agentDefinitionResultKindSchema,
  publishedVersion: z.number().int().nullable(),
  draftVersion: z.number().int().nullable(),
  status: z.enum(['draft', 'published', 'published_with_draft', 'archived']),
  updatedAt: z.string(),
})

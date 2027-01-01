import { NextResponse } from 'next/server'
import { z } from 'zod'
import { moneySnapshotSchema } from '@open-mercato/shared/lib/money'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  AGENTS_AUTHOR_FEATURE,
  loadCallerAcl,
} from '../../../lib/authoring/agentDefinitionValidation'
import { loadAuthoringCatalog } from '../../../lib/authoring/loadAuthoringCatalog'
import {
  agentDefErrorSchema,
  resolveAgentDefinitionRequestScope,
  type AgentDefHandlerContext,
} from '../helpers'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: [AGENTS_AUTHOR_FEATURE] },
}

export async function GET(req: Request, ctx: AgentDefHandlerContext = {}) {
  const resolved = await resolveAgentDefinitionRequestScope(req, ctx)
  if (!resolved.ok) return resolved.response

  const em = (resolved.container.resolve('em') as EntityManager).fork()
  const [callerAcl, translations] = await Promise.all([
    loadCallerAcl({
      container: resolved.container,
      auth: resolved.auth,
      tenantId: resolved.tenantId,
      organizationId: resolved.organizationId,
    }),
    resolveTranslations(),
  ])

  const catalog = await loadAuthoringCatalog({
    container: resolved.container,
    em,
    tenantId: resolved.tenantId,
    organizationId: resolved.organizationId,
    callerAcl,
    translate: translations.translate,
  })

  return NextResponse.json(catalog)
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'Authoring catalog for UI-defined agents',
  methods: {
    GET: {
      summary: 'Return caller-permitted read-only tools, skills, allowed actions, and configured allowlisted providers/models',
      responses: [
        {
          status: 200,
          description: 'Authoring catalog',
          schema: z.object({
            tools: z.array(
              z.object({
                id: z.string(),
                moduleId: z.string(),
                label: z.string(),
                description: z.string(),
                requiredFeatures: z.array(z.string()),
                estimatedTokens: z.number().int().optional(),
              }),
            ),
            skills: z.array(
              z.object({
                id: z.string(),
                label: z.string(),
                description: z.string(),
                tools: z.array(z.string()),
                estimatedTokens: z.number().int().optional(),
              }),
            ),
            allowedActions: z.array(
              z.object({
                id: z.string(),
                kind: z.enum(['command', 'activity']),
                label: z.string(),
                risk: z.enum(['low', 'medium', 'high']).nullable(),
              }),
            ),
            providers: z.array(
              z.object({
                id: z.string(),
                label: z.string(),
                defaultModel: z.string().nullable().optional(),
                models: z.array(
                  z.object({
                    id: z.string(),
                    label: z.string(),
                    tags: z.array(z.string()).optional(),
                    inputModalities: z.array(z.enum(['text', 'image', 'pdf'])).optional(),
                    pricing: z
                      .object({
                        inputPerMillionUsd: moneySnapshotSchema,
                        outputPerMillionUsd: moneySnapshotSchema,
                      })
                      .nullable()
                      .optional(),
                  }),
                ),
              }),
            ),
            resolvedDefault: z
              .object({
                providerId: z.string(),
                modelId: z.string(),
                source: z.string(),
              })
              .nullable(),
            availableFeatures: z
              .array(
                z.object({
                  id: z.string(),
                  title: z.string(),
                  module: z.string(),
                }),
              )
              .optional(),
            attachmentLimits: z
              .object({
                defaults: z.object({
                  maxCount: z.number().int(),
                  maxImageBytes: z.number().int(),
                  maxPdfBytes: z.number().int(),
                  maxTextBytes: z.number().int(),
                  maxTextChars: z.number().int(),
                  maxTotalBytes: z.number().int(),
                }),
                ceilings: z.object({
                  maxCount: z.number().int(),
                  maxImageBytes: z.number().int(),
                  maxPdfBytes: z.number().int(),
                  maxTextBytes: z.number().int(),
                  maxTextChars: z.number().int(),
                  maxTotalBytes: z.number().int(),
                }),
              })
              .optional(),
          }),
        },
      ],
      errors: [
        { status: 400, description: 'Single organization selection required (`organization_scope_required`)', schema: agentDefErrorSchema },
        { status: 401, description: 'Unauthorized', schema: agentDefErrorSchema },
        { status: 403, description: 'Missing agent_orchestrator.agents.author', schema: agentDefErrorSchema },
      ],
    },
  },
}

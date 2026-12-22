import { z, type ZodTypeAny } from 'zod'
import type { OpenApiResponseDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  createCrudOpenApiFactory,
  createPagedListResponseSchema as createSharedPagedListResponseSchema,
  defaultCreateResponseSchema as sharedDefaultCreateResponseSchema,
  defaultOkResponseSchema as sharedDefaultOkResponseSchema,
  type CrudOpenApiOptions,
} from '@open-mercato/shared/lib/openapi/crud'

export const ELEVENLABS_OPENAPI_TAG = 'ElevenLabs'

export const defaultCreateResponseSchema = sharedDefaultCreateResponseSchema
export const defaultOkResponseSchema = sharedDefaultOkResponseSchema

export const errorResponseSchema = z.object({
  ok: z.literal(false).optional(),
  error: z.string(),
  code: z.string().optional(),
})

export const elevenLabsErrors: OpenApiResponseDoc[] = [
  { status: 404, description: 'Enterprise modules disabled, or binding/remote resource not found', schema: errorResponseSchema },
  { status: 409, description: 'Integration disabled, not configured, or binding still provisioned', schema: errorResponseSchema },
  {
    status: 429,
    description: 'ElevenLabs rate limited the request',
    schema: errorResponseSchema.extend({ retryAfter: z.number().nullable().optional() }),
  },
  { status: 502, description: 'ElevenLabs rejected or failed the request', schema: errorResponseSchema },
]

export function createPagedListResponseSchema(itemSchema: ZodTypeAny) {
  return createSharedPagedListResponseSchema(itemSchema, { paginationMetaOptional: true })
}

const buildCrudOpenApi = createCrudOpenApiFactory({
  defaultTag: ELEVENLABS_OPENAPI_TAG,
  defaultCreateResponseSchema,
  defaultOkResponseSchema,
  makeListDescription: ({ pluralLower }) =>
    `Returns a paginated collection of ${pluralLower} scoped to the selected organization.`,
})

export function createElevenLabsCrudOpenApi(options: CrudOpenApiOptions): OpenApiRouteDoc {
  return buildCrudOpenApi(options)
}

export const agentMirrorSchema = z.object({
  agentId: z.string(),
  name: z.string().nullable(),
  firstMessage: z.string().nullable(),
  language: z.string().nullable(),
  prompt: z.string().nullable(),
  llm: z.string().nullable(),
  voiceId: z.string().nullable(),
  maxDurationSeconds: z.number().nullable(),
  toolIds: z.array(z.string()),
  knowledgeBaseCount: z.number(),
  versionId: z.string().nullable(),
  branchId: z.string().nullable(),
  updatedAt: z.string().nullable(),
})

export const driftReportSchema = z.object({
  status: z.enum(['in_sync', 'drifted', 'unknown']),
  snapshotVersionId: z.string().nullable(),
  remoteVersionId: z.string().nullable(),
  snapshotUpdatedAt: z.string().nullable(),
  remoteUpdatedAt: z.string().nullable(),
  warnings: z.array(z.string()),
  security: z.object({ authEnabled: z.boolean(), enabledOverrides: z.array(z.string()) }).nullable(),
})

export const provisioningDiffSchema = z.object({
  create: z.array(z.string()),
  update: z.array(z.string()),
  remove: z.array(z.string()),
  retryRemovals: z.array(z.string()).describe('Remote tool ids whose deletion failed earlier; deleted again on this run'),
  keptForeignToolCount: z.number(),
  overridesToDisable: z.array(z.string()),
  enableAuth: z.boolean(),
  webhook: z.enum(['reuse', 'create', 'manual']),
  warnings: z.array(z.string()),
  errors: z.array(z.object({ code: z.string(), toolName: z.string().optional() })),
})

export const conversationStatusSchema = z.enum([
  'requested',
  'in_progress',
  'ending',
  'completed',
  'declined',
  'missed',
  'failed',
  'expired',
])

export const conversationInviteeRequestSchema = z.object({
  token: z.string().optional().describe('Single-use link token for a `link` invitee (alternatively the X-OM-Conversation-Link header)'),
})

export const conversationInviteeErrors: OpenApiResponseDoc[] = [
  { status: 400, description: 'Invalid conversation id', schema: errorResponseSchema },
  { status: 404, description: 'Enterprise modules disabled, or `conversation_not_found`: the conversation does not exist, no session, API key or link token was presented, or the caller is not the bound invitee (indistinguishable by design)', schema: errorResponseSchema },
  { status: 409, description: 'Integration disabled, conversation no longer in a state that allows the action, or missed', schema: errorResponseSchema },
  { status: 413, description: 'Request body larger than 4 KB', schema: errorResponseSchema },
  { status: 429, description: 'Too many requests from this client', schema: errorResponseSchema },
  { status: 502, description: 'ElevenLabs rejected or failed the token request', schema: errorResponseSchema },
]

export const toolRouteResponseSchema = z.union([
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({ ok: z.literal(false), error: z.enum(['not_allowed', 'expired', 'invalid_arguments', 'conflict', 'unavailable']) }),
])

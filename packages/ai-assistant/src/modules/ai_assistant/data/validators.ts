import { z } from 'zod'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import {
  AI_PENDING_ACTION_CHANNELS,
  AI_PENDING_ACTION_STATUSES,
} from '../lib/pending-action-types'
import { withAllowedChatFilePreviews } from '../lib/conversation-files'

/**
 * Zod validators for the server-side AI chat conversation APIs.
 *
 * Spec: `2026-05-05-ai-chat-server-side-conversation-storage`. Used by the
 * REST routes under `api/ai/conversations/...` and by the repository to keep
 * input shapes aligned with the database constraints declared in
 * `data/entities.ts`.
 */

/** Page-context snapshot persisted on a conversation row. */
export const aiChatPageContextSchema = z
  .object({
    pageId: z.string().min(1).max(256).optional(),
    entityType: z.string().min(1).max(256).optional(),
    recordId: z.string().min(1).max(256).optional(),
  })
  .passthrough()

export type AiChatPageContextInput = z.infer<typeof aiChatPageContextSchema>

const aiAgentIdSchema = z
  .string()
  .trim()
  .min(1, 'agentId must be a non-empty string')
  .max(256, 'agentId exceeds the maximum length of 256 characters')

const conversationIdSchema = z
  .string()
  .trim()
  .min(1, 'conversationId must be a non-empty string')
  .max(128, 'conversationId exceeds the maximum length of 128 characters')

const titleSchema = z.string().trim().min(1).max(200)

/** `POST /api/ai_assistant/ai/conversations` */
export const aiChatConversationCreateSchema = z.object({
  agentId: aiAgentIdSchema,
  conversationId: conversationIdSchema.optional(),
  title: titleSchema.optional(),
  pageContext: aiChatPageContextSchema.nullable().optional(),
})

export type AiChatConversationCreateInput = z.infer<typeof aiChatConversationCreateSchema>

/** `GET /api/ai_assistant/ai/conversations?agent=&status=&limit=&cursor=` */
export const aiChatConversationListQuerySchema = z.object({
  agent: aiAgentIdSchema.optional(),
  status: z.enum(['open', 'closed']).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().trim().min(1).max(200).optional(),
})

export type AiChatConversationListQuery = z.infer<typeof aiChatConversationListQuerySchema>

/** `PATCH /api/ai_assistant/ai/conversations/:conversationId` */
export const aiChatConversationUpdateSchema = z
  .object({
    title: titleSchema.nullable().optional(),
    status: z.enum(['open', 'closed']).optional(),
    pageContext: aiChatPageContextSchema.nullable().optional(),
  })
  .refine(
    (value) =>
      typeof value.title !== 'undefined' ||
      typeof value.status !== 'undefined' ||
      typeof value.pageContext !== 'undefined',
    { message: 'At least one of title, status, or pageContext is required.' },
  )

export type AiChatConversationUpdateInput = z.infer<typeof aiChatConversationUpdateSchema>

const messageRoleSchema = z.enum(['user', 'assistant', 'system'])

/**
 * Shared message-body shape. `clientMessageId` is the idempotency key for
 * retries and lazy imports; `content` is capped to keep transcript rows
 * bounded; `uiParts` / `attachmentIds` / `files` accept the serializable
 * subset the chat UI already produces. The UI strips attachment previews before
 * upload; a preview that arrives anyway is kept only when it is an inline raster
 * image or one of the application's own attachment URLs.
 */
const messageBaseSchema = z.object({
  clientMessageId: z.string().trim().min(1).max(128).optional(),
  role: messageRoleSchema,
  content: z.string().max(64_000),
  uiParts: z.array(z.unknown()).max(64).optional(),
  // Transcript references include opaque legacy IDs. Live uploads have stricter turn schemas.
  attachmentIds: z.array(z.string().trim().min(1).max(128)).max(32).optional(),
  files: z
    .array(
      z
        .object({
          id: z.string().trim().min(1).max(128).optional(),
          name: z.string().trim().min(1).max(256).optional(),
          mimeType: z.string().trim().min(1).max(128).optional(),
          size: z.number().int().nonnegative().optional(),
        })
        .passthrough()
        .transform(withAllowedChatFilePreviews),
    )
    .max(32)
    .optional(),
  model: z.string().trim().min(1).max(128).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

/** `POST /api/ai_assistant/ai/conversations/import` */
export const aiChatConversationImportSchema = z.object({
  conversation: z.object({
    conversationId: conversationIdSchema,
    agentId: aiAgentIdSchema,
    title: titleSchema.optional(),
    status: z.enum(['open', 'closed']).optional(),
    pageContext: aiChatPageContextSchema.nullable().optional(),
  }),
  messages: z.array(messageBaseSchema).max(100),
})

export type AiChatConversationImportInput = z.infer<typeof aiChatConversationImportSchema>

/** Transcript GET query: `?limit=&before=` */
export const aiChatConversationTranscriptQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  before: z.string().trim().min(1).max(200).optional(),
})

export type AiChatConversationTranscriptQuery = z.infer<
  typeof aiChatConversationTranscriptQuerySchema
>

/** Internal payload accepted by the repository when appending a single message. */
export const aiChatMessageAppendSchema = messageBaseSchema

export type AiChatMessageAppendInput = z.infer<typeof aiChatMessageAppendSchema>

export const AI_PENDING_ACTION_LIST_DEFAULT_PAGE_SIZE = 25

export const AI_PENDING_ACTION_LIST_MAX_PAGE_SIZE = 100

/** `GET /api/ai_assistant/ai/actions?status=&channel=&toolName=&mine=&page=&pageSize=` */
export const aiPendingActionListQuerySchema = z.object({
  status: z.enum(AI_PENDING_ACTION_STATUSES).optional(),
  channel: z.enum(AI_PENDING_ACTION_CHANNELS).optional(),
  toolName: z.string().trim().min(1).max(256).optional(),
  mine: z
    .string()
    .trim()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value === '') return undefined
      const parsed = parseBooleanToken(value)
      if (parsed === null) {
        ctx.addIssue({ code: 'custom', message: 'mine must be a boolean token' })
        return z.NEVER
      }
      return parsed
    }),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce
    .number()
    .int()
    .min(1)
    .max(AI_PENDING_ACTION_LIST_MAX_PAGE_SIZE)
    .default(AI_PENDING_ACTION_LIST_DEFAULT_PAGE_SIZE),
})

export type AiPendingActionListQuery = z.infer<typeof aiPendingActionListQuerySchema>

export const AI_AGENT_RUN_LIST_DEFAULT_PAGE_SIZE = 25

export const AI_AGENT_RUN_LIST_MAX_PAGE_SIZE = 100

export const AI_AGENT_RUN_CHANNELS = [
  'chat',
  'playground',
  'run-object',
  'mcp',
  'tools-api',
  'internal',
] as const

export const AI_AGENT_RUN_STATUSES = ['completed', 'failed', 'aborted'] as const

const runConversationIdSchema = z.string().trim().min(1).max(128)

const runIsoDateSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((value) => !Number.isNaN(Date.parse(value)), { message: 'must be an ISO date' })

/** `GET /api/ai_assistant/ai/runs?agentId&channel&status&userId&conversationId&from&to&page&pageSize` */
export const aiAgentRunListQuerySchema = z
  .object({
    agentId: z.string().trim().min(1).max(256).optional(),
    channel: z.enum(AI_AGENT_RUN_CHANNELS).optional(),
    status: z.enum(AI_AGENT_RUN_STATUSES).optional(),
    userId: z.string().uuid().optional(),
    conversationId: runConversationIdSchema.optional(),
    from: runIsoDateSchema.optional(),
    to: runIsoDateSchema.optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce
      .number()
      .int()
      .min(1)
      .max(AI_AGENT_RUN_LIST_MAX_PAGE_SIZE)
      .default(AI_AGENT_RUN_LIST_DEFAULT_PAGE_SIZE),
  })
  .refine((value) => !value.from || !value.to || Date.parse(value.from) <= Date.parse(value.to), {
    message: 'from must not be after to',
    path: ['from'],
  })

export type AiAgentRunListQuery = z.infer<typeof aiAgentRunListQuerySchema>

/** `GET /api/ai_assistant/ai/runs/:id` path parameter */
export const aiAgentRunDetailParamsSchema = z.object({
  id: z.string().uuid(),
})

export type AiAgentRunDetailParams = z.infer<typeof aiAgentRunDetailParamsSchema>

/** `GET /api/ai_assistant/ai/conversations/:conversationId/runs` path parameter */
export const aiAgentConversationRunsParamsSchema = z.object({
  conversationId: runConversationIdSchema,
})

export type AiAgentConversationRunsParams = z.infer<typeof aiAgentConversationRunsParamsSchema>

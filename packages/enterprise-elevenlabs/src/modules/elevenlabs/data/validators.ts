import { z } from 'zod'

export const BINDING_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/
export const DYNAMIC_VARIABLE_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/
const SECRET_LOOKING_PATTERN = /^(sk|sk_live|sk_test|omts|omk|whsec|xi)[_-]|^[A-Za-z0-9+/_-]{40,}={0,2}$/

export const MAX_DURATION_MIN = 30
export const MAX_DURATION_MAX = 7200
export const RING_TIMEOUT_MIN = 10
export const RING_TIMEOUT_MAX = 600

export const channelSchema = z.literal('browser')

const identifierPath = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[a-zA-Z_][a-zA-Z0-9_]*(\.[a-zA-Z_][a-zA-Z0-9_]*)*$/)

export const variableMappingEntrySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('subject'), field: identifierPath }),
  z.object({ kind: z.literal('input'), path: identifierPath }),
  z.object({
    kind: z.literal('literal'),
    value: z.union([z.string().max(500), z.number().finite(), z.boolean()]),
  }),
])

export function looksLikeSecret(value: unknown): boolean {
  return typeof value === 'string' && SECRET_LOOKING_PATTERN.test(value.trim())
}

export const variableMappingSchema = z
  .record(z.string(), variableMappingEntrySchema)
  .superRefine((mapping, ctx) => {
    const names = Object.keys(mapping)
    if (names.length > 50) {
      ctx.addIssue({ code: 'custom', message: 'Too many dynamic variables', params: { i18nKey: 'elevenlabs.errors.variableMappingTooLarge', i18nFallback: 'Too many dynamic variables (max 50).' } })
    }
    for (const name of names) {
      if (!DYNAMIC_VARIABLE_NAME_PATTERN.test(name) || name.startsWith('system__')) {
        ctx.addIssue({
          code: 'custom',
          path: [name],
          message: 'Invalid dynamic variable name',
          params: { i18nKey: 'elevenlabs.errors.variableNameInvalid', i18nFallback: 'Invalid dynamic variable name.' },
        })
      }
      const entry = mapping[name]
      if (entry?.kind === 'literal' && looksLikeSecret(entry.value)) {
        ctx.addIssue({
          code: 'custom',
          path: [name],
          message: 'Literal values must not contain secrets',
          params: { i18nKey: 'elevenlabs.errors.variableLiteralSecret', i18nFallback: 'Literal values must not contain secrets.' },
        })
      }
    }
  })

const toolNameSchema = z.string().trim().min(1).max(128)

const remoteIdSchema = z.string().trim().min(1).max(200)

export const bindingCreateSchema = z.object({
  key: z.string().trim().regex(BINDING_KEY_PATTERN),
  name: z.string().trim().min(1).max(200),
  remoteAgentId: remoteIdSchema,
  remoteBranchId: remoteIdSchema.nullable().optional(),
  aoAgentId: z.string().trim().min(1).max(200).optional(),
  channels: z.array(channelSchema).min(1).max(1).optional(),
  allowedTools: z.array(toolNameSchema).max(64).optional(),
  variableMapping: variableMappingSchema.optional(),
  maxDurationSeconds: z.number().int().min(MAX_DURATION_MIN).max(MAX_DURATION_MAX).optional(),
  ringTimeoutSeconds: z.number().int().min(RING_TIMEOUT_MIN).max(RING_TIMEOUT_MAX).optional(),
  writeSubjectNote: z.boolean().optional(),
  isActive: z.boolean().optional(),
})
export type BindingCreateInput = z.infer<typeof bindingCreateSchema>

/** `remoteAgentId` and `key` are immutable: a different agent is a different binding. */
export const bindingUpdateSchema = z.object({
  id: z.uuid(),
  name: z.string().trim().min(1).max(200).optional(),
  remoteBranchId: remoteIdSchema.nullable().optional(),
  aoAgentId: z.string().trim().min(1).max(200).optional(),
  channels: z.array(channelSchema).min(1).max(1).optional(),
  allowedTools: z.array(toolNameSchema).max(64).optional(),
  variableMapping: variableMappingSchema.optional(),
  maxDurationSeconds: z.number().int().min(MAX_DURATION_MIN).max(MAX_DURATION_MAX).optional(),
  ringTimeoutSeconds: z.number().int().min(RING_TIMEOUT_MIN).max(RING_TIMEOUT_MAX).optional(),
  writeSubjectNote: z.boolean().optional(),
  isActive: z.boolean().optional(),
})
export type BindingUpdateInput = z.infer<typeof bindingUpdateSchema>

export const bindingDeleteSchema = z.object({ id: z.uuid() })

export const bindingIdSchema = z.object({ id: z.uuid() })

export const provisionToolsSchema = z.object({
  id: z.uuid(),
  dryRun: z.boolean().optional(),
})
export type ProvisionToolsInput = z.infer<typeof provisionToolsSchema>

export const remoteAgentsQuerySchema = z.object({
  search: z.string().trim().max(200).optional(),
  cursor: z.string().trim().max(500).optional(),
})

export const bindingListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  search: z.string().trim().max(200).optional(),
  id: z.uuid().optional(),
})

/**
 * Result of a voice conversation run. `outcome` is provider-neutral (`completed`, `declined`,
 * `missed`, `ended_by_user`, `failed`, or an agent-defined value such as `booked`); `summary` and
 * `collected` (the data-collection results) come from the post-call analysis. The field is not named
 * `data`: AO unwraps a top-level `data` key of a research result as its envelope.
 */
export const VOICE_CONVERSATION_SUMMARY_MAX_LENGTH = 4000

export const voiceConversationResultSchema = z.object({
  outcome: z.string().trim().min(1).max(100),
  summary: z.string().max(VOICE_CONVERSATION_SUMMARY_MAX_LENGTH).nullable(),
  collected: z.record(z.string(), z.unknown()),
})
export type VoiceConversationResult = z.infer<typeof voiceConversationResultSchema>

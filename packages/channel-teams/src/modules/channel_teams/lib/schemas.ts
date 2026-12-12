import { z } from 'zod'

const id = z.string().trim().min(1).max(512)
const optionalText = z.string().max(1024).optional()

const channelAccountSchema = z
  .object({ id, name: optionalText, aadObjectId: z.string().trim().min(1).max(128).optional() })
  .passthrough()

/** Inbound Bot Framework Activity, only the fields the bot reads. Unknown fields pass through untouched. */
export const teamsInboundActivitySchema = z
  .object({
    type: z.string().min(1).max(64),
    id: z.string().max(512).optional(),
    channelId: z.string().min(1).max(64),
    serviceUrl: z.string().min(1).max(2048),
    from: channelAccountSchema,
    recipient: channelAccountSchema.optional(),
    conversation: z
      .object({
        id,
        conversationType: z.string().max(64).optional(),
        tenantId: z.string().max(128).optional(),
      })
      .passthrough(),
    channelData: z
      .object({ tenant: z.object({ id: z.string().max(128).optional() }).passthrough().optional() })
      .passthrough()
      .optional(),
    action: z.string().max(64).optional(),
    membersAdded: z.array(channelAccountSchema).max(256).optional(),
    membersRemoved: z.array(channelAccountSchema).max(256).optional(),
    text: z.string().max(28_000).optional(),
  })
  .passthrough()

export type TeamsInboundActivity = z.infer<typeof teamsInboundActivitySchema>

export const botRouteParamsSchema = z.object({
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
})

export const linkTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)

export const linkPreviewQuerySchema = z.object({ token: linkTokenSchema.optional() })

export const linkConfirmBodySchema = z.object({ token: linkTokenSchema })

export const linkPreviewResponseSchema = z.object({
  linkId: z.string().uuid(),
  displayName: z.string().nullable(),
  expiresAt: z.string(),
  updatedAt: z.string(),
})

export const linkStatusResponseSchema = z.object({
  status: z.enum(['none', 'pending', 'active', 'blocked', 'uninstalled']),
  linkId: z.string().uuid().nullable(),
  displayName: z.string().nullable(),
  linkedAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
})

export const linkConfirmResponseSchema = z.object({
  ok: z.literal(true),
  linkId: z.string().uuid(),
  status: z.literal('active'),
  displayName: z.string().nullable(),
  linkedAt: z.string(),
  updatedAt: z.string(),
})

export const errorResponseSchema = z.object({ error: z.string() })

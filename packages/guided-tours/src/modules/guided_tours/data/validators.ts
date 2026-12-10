import { z } from 'zod'

export const guidedToursConfigResponseSchema = z.object({
  enabled: z.boolean(),
  embedded: z.object({
    enabled: z.boolean(),
    allowedOrigins: z.array(z.string()),
    navAllowlist: z.array(z.string()),
  }),
  standalone: z.object({
    enabled: z.boolean(),
  }),
  anchorTimeoutMs: z.number().int(),
  moduleVersion: z.string(),
})

export type GuidedToursConfigResponse = z.infer<typeof guidedToursConfigResponseSchema>

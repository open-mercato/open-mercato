import { z } from 'zod'

const GUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

const optionalTrimmed = (schema: z.ZodString) =>
  z.preprocess((value) => {
    if (typeof value !== 'string') return undefined
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }, schema.optional())

export const teamsCredentialsSchema = z
  .object({
    appId: z.string({ error: 'App ID required' }).trim().regex(GUID_PATTERN, 'App ID must be a GUID'),
    clientSecret: z.string({ error: 'Client secret required' }).min(1, 'Client secret required'),
    entraTenantId: z.string({ error: 'Tenant ID required' }).trim().regex(GUID_PATTERN, 'Tenant ID must be a GUID'),
    publicBaseUrl: optionalTrimmed(
      z.string().url('Public base URL must be a valid URL').refine((value) => value.startsWith('https://'), {
        message: 'Public base URL must use https',
      }),
    ),
    botDisplayName: optionalTrimmed(z.string().max(30, 'Bot display name must be 30 characters or fewer')),
  })
  .strict()

export type TeamsCredentials = z.infer<typeof teamsCredentialsSchema>

import { z } from 'zod'

export const googleClientCredentialsSchema = z
  .object({
    clientId: z.string().min(1, 'OAuth Client ID required'),
    clientSecret: z.string().min(1, 'OAuth Client Secret required'),
    /** Comma- or whitespace-separated scopes; blank uses provider defaults. */
    scopes: z.string().optional(),
  })
  .strict()

export type GoogleClientCredentials = z.infer<typeof googleClientCredentialsSchema>

export const googleUserCredentialsSchema = z
  .object({
    accessToken: z.string({ error: 'Access token required' }).min(1, 'Access token required'),
    refreshToken: z.string().optional(),
    expiresAt: z.string().datetime().optional(),
    scopes: z.array(z.string()).optional(),
    email: z.string().email().optional(),
  })
  .strip()

export type GoogleUserCredentials = z.infer<typeof googleUserCredentialsSchema>

export function parseScopes(
  value: string | undefined,
  defaults: readonly string[] = [],
): string[] {
  if (!value || !value.trim()) return [...defaults]
  return value
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

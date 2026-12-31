import { z } from 'zod'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'

export const SES_SERVER_IDENTITY_ENV_VAR = 'OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY'

export const SES_SERVER_IDENTITY_DISABLED_MESSAGE =
  'Amazon SES channels use the server AWS identity, which is disabled by default. An operator must set OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY=true to allow SES channels.'

const AWS_REGION_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$/

export function isSesServerIdentityAllowed(): boolean {
  return parseBooleanWithDefault(process.env.OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY, false)
}

export const sesCredentialsSchema = z.object({
  region: z
    .string()
    .trim()
    .min(1, 'AWS region is required')
    .max(64, 'AWS region is too long')
    .regex(AWS_REGION_PATTERN, 'AWS region must be a valid AWS region identifier (e.g. eu-west-2)'),
  fromAddress: z.string().trim().email('From address must be a valid email'),
  configurationSetName: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().trim().min(1).max(256).optional(),
  ),
})

export type SesCredentials = z.infer<typeof sesCredentialsSchema>

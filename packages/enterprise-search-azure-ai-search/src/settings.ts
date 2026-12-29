import { z } from 'zod'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'

const endpoint = z.url().refine((value) => {
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  return url.protocol === 'https:'
    && /^[a-z0-9][a-z0-9-]*\.search\.windows\.net$/.test(url.hostname)
    && !url.username && !url.password && !url.port
    && url.pathname === '/' && !url.search && !url.hash
})

const options = {
  endpoint,
  tenancyMode: z.enum(['shared-index', 'per-tenant-index']).default('shared-index'),
  indexPrefix: z.string().max(74).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).default('om'),
  autoCreateIndex: z.boolean().default(true),
  timeoutMs: z.coerce.number().int().min(1).max(300_000).default(30_000),
}

const credential = z.string().trim().min(1)

export const azureSearchSettingsSchema = z.preprocess(
  (input) => typeof input === 'object' && input !== null && !Array.isArray(input)
    ? { auth: 'entra', ...Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) }
    : input,
  z.discriminatedUnion('auth', [
    z.strictObject({
      ...options,
      auth: z.literal('entra'),
      managedIdentityClientId: credential.optional(),
    }),
    z.strictObject({
      ...options,
      auth: z.literal('api-key'),
      apiKey: credential,
      queryApiKey: credential.optional(),
    }),
  ]),
)

export type AzureSearchSettings = z.output<typeof azureSearchSettingsSchema>

export function azureSearchSettingsFromEnv(env: NodeJS.ProcessEnv) {
  const auth = env.OM_SEARCH_AZURE_AUTH ?? 'entra'
  const autoCreate = env.OM_SEARCH_AZURE_AUTO_CREATE_INDEX
  return {
    auth,
    endpoint: env.OM_SEARCH_AZURE_ENDPOINT,
    tenancyMode: env.OM_SEARCH_AZURE_TENANCY_MODE,
    indexPrefix: env.OM_SEARCH_AZURE_INDEX_PREFIX,
    autoCreateIndex: autoCreate === undefined ? undefined : parseBooleanToken(autoCreate) ?? autoCreate,
    timeoutMs: env.OM_SEARCH_AZURE_TIMEOUT_MS,
    ...(auth === 'api-key'
      ? { apiKey: env.OM_SEARCH_AZURE_API_KEY, queryApiKey: env.OM_SEARCH_AZURE_QUERY_API_KEY }
      : { managedIdentityClientId: env.OM_SEARCH_AZURE_MANAGED_IDENTITY_CLIENT_ID }),
  }
}

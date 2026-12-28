import { z } from 'zod'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'

export const settingsSchema = z.strictObject({
  endpoint: z.url({ protocol: /^https$/ }).refine((value) => {
    const url = new URL(value)
    return url.hostname.length > 0 && url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password
  }).transform((value) => new URL(value).origin),
  region: z.string().regex(/^[a-z0-9-]+$/),
  mode: z.enum(['managed', 'serverless']),
  auth: z.enum(['iam', 'basic']).default('iam'),
  username: z.string().min(1).optional(),
  password: z.string().min(1).optional(),
  indexPrefix: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/).default('om'),
  refresh: z.enum(['false', 'wait_for']).optional(),
  allowServerlessScanPurge: z.boolean().default(true),
  timeoutMs: z.coerce.number().int().min(1).max(300_000).default(30_000),
  shards: z.coerce.number().int().min(1).max(1024).optional(),
  replicas: z.coerce.number().int().min(0).max(20).optional(),
}).refine((settings) => settings.mode !== 'serverless' || (
  settings.auth === 'iam' && settings.refresh === undefined
    && settings.shards === undefined && settings.replicas === undefined
)).refine((settings) => settings.auth !== 'basic' || Boolean(settings.username && settings.password))

export type Settings = z.output<typeof settingsSchema>

const environment = {
  endpoint: 'ENDPOINT',
  region: 'REGION',
  mode: 'MODE',
  auth: 'AUTH',
  username: 'USERNAME',
  password: 'PASSWORD',
  indexPrefix: 'INDEX_PREFIX',
  refresh: 'REFRESH',
  allowServerlessScanPurge: 'ALLOW_SERVERLESS_SCAN_PURGE',
  timeoutMs: 'TIMEOUT_MS',
  shards: 'SHARDS',
  replicas: 'REPLICAS',
} as const

const prefix = 'OM_SEARCH_AWS_OPENSEARCH_'
export const settingsFields = Object.values(environment).map((suffix) => prefix + suffix)

export function readSettings(env: NodeJS.ProcessEnv = process.env) {
  const values = Object.fromEntries(
    Object.entries(environment).map(([field, suffix]) => [field, env[prefix + suffix]]),
  )
  return {
    ...values,
    allowServerlessScanPurge: parseBooleanWithDefault(values.allowServerlessScanPurge, true),
  }
}

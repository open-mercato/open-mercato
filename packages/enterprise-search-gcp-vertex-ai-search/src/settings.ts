import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { z } from 'zod'
import { FulltextProviderError } from '@open-mercato/shared/lib/search/fulltext-provider'

const segment = z.string().regex(/^[A-Za-z0-9_-]+$/)
const settingsFields = z.strictObject({
  projectId: segment,
  location: z.enum(['global', 'us', 'eu']),
  collection: segment.default('default_collection'),
  tenancyMode: z.enum(['shared-datastore', 'per-tenant-datastore']).default('shared-datastore'),
  dataStoreId: segment.optional(),
  tenantDataStores: z.record(z.string().min(1), segment).optional(),
  branchId: segment.default('default_branch'),
  servingConfig: segment.default('default_search'),
  keyFile: z.string().min(1).optional(),
  allowSharedScanPurge: z.boolean().default(true),
  timeoutMs: z.coerce.number().int().positive().max(2_147_483_647).default(30_000),
})

export const settingsSchema = settingsFields.refine((settings) => {
  if (settings.tenancyMode === 'shared-datastore') return Boolean(settings.dataStoreId)
  const stores = Object.values(settings.tenantDataStores ?? {})
  return stores.length > 0 && new Set(stores).size === stores.length
})

export type VertexSettings = z.output<typeof settingsSchema>

export const environmentFields = {
  projectId: 'OM_SEARCH_GCP_PROJECT_ID',
  location: 'OM_SEARCH_GCP_LOCATION',
  collection: 'OM_SEARCH_GCP_COLLECTION',
  tenancyMode: 'OM_SEARCH_GCP_TENANCY_MODE',
  dataStoreId: 'OM_SEARCH_GCP_DATA_STORE_ID',
  tenantDataStores: 'OM_SEARCH_GCP_TENANT_DATA_STORES',
  branchId: 'OM_SEARCH_GCP_BRANCH_ID',
  servingConfig: 'OM_SEARCH_GCP_SERVING_CONFIG',
  keyFile: 'OM_SEARCH_GCP_KEY_FILE',
  allowSharedScanPurge: 'OM_SEARCH_GCP_ALLOW_SHARED_SCAN_PURGE',
  timeoutMs: 'OM_SEARCH_GCP_TIMEOUT_MS',
} satisfies Record<keyof VertexSettings, string>

export function invalidSettings() {
  return new FulltextProviderError('invalid_settings', { retryable: false })
}

export function readSettings(env: NodeJS.ProcessEnv) {
  const values = Object.fromEntries(Object.entries(environmentFields).map(([field, key]) => [field, env[key]]))
  try {
    if (values.tenantDataStores !== undefined) values.tenantDataStores = JSON.parse(values.tenantDataStores)
    if (values.allowSharedScanPurge !== undefined) {
      return { ...values, allowSharedScanPurge: z.stringbool().parse(values.allowSharedScanPurge) }
    }
    return values
  } catch {
    throw invalidSettings()
  }
}

const credentialsSchema = z.object({
  type: z.literal('service_account'),
  client_email: z.string().min(1),
  private_key: z.string().min(1),
  project_id: z.string().min(1),
})

export async function readKeyFile(path: string) {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await file.stat()
      if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600) throw invalidSettings()
      return credentialsSchema.parse(JSON.parse(await file.readFile('utf8')))
    } finally {
      await file.close()
    }
  } catch {
    throw invalidSettings()
  }
}

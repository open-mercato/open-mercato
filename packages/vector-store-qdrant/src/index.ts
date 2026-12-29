import { z } from 'zod'
import packageMetadata from '../package.json' with { type: 'json' }
import { QdrantClientError, QdrantRestClient } from './client'
import { createQdrantVectorDriver, type QdrantVectorDriver } from './driver'
import { computeQdrantPointId } from './uuidv5'

export { QdrantClientError, QdrantRestClient, computeQdrantPointId, createQdrantVectorDriver }
export type * from './client'
export type * from './driver'

export const QDRANT_PROVIDER_ID = 'open-mercato/qdrant' as const
export const QDRANT_PROVIDER_CONTRACT_VERSION = 1 as const
export const QDRANT_PROVIDER_LABEL = 'Qdrant' as const
export const QDRANT_PROVIDER_VERSION: string = packageMetadata.version

const COLLECTION_NAME_REGEX = /^[a-zA-Z0-9._-]+$/

export const qdrantProviderSettingsSchema = z
  .object({
    url: z
      .string()
      .url()
      .refine((value) => {
        try {
          const parsed = new URL(value)
          return parsed.protocol === 'http:' || parsed.protocol === 'https:'
        } catch {
          return false
        }
      }, 'Qdrant URL must use http or https'),
    apiKey: z.string().min(1).optional(),
    collection: z.string().min(1).max(128).regex(COLLECTION_NAME_REGEX).default('open_mercato_vectors'),
    dimension: z.number().int().min(1).max(65536).default(1536),
    distance: z.enum(['Cosine', 'Euclid', 'Dot']).default('Cosine'),
    timeoutMs: z.number().int().min(500).max(120_000).default(10_000),
    healthCacheTtlMs: z.number().int().min(0).max(300_000).optional(),
  })
  .strict()

export type QdrantProviderSettings = z.infer<typeof qdrantProviderSettingsSchema>

export const QDRANT_CAPABILITIES = Object.freeze({
  indexDocFilter: false,
  accessTerms: false,
  list: true,
  count: true,
  purge: true,
  removeOrphans: true,
  tableDimension: true,
  deleteForPrivacy: true,
})

export function describeQdrantConfigFields(
  env: Record<string, string | undefined> = process.env,
) {
  return [
    {
      name: 'QDRANT_URL',
      set: Boolean(env.QDRANT_URL?.trim()),
      hint: 'Qdrant HTTP/HTTPS server URL (for example http://localhost:6333)',
      required: true,
    },
    {
      name: 'QDRANT_API_KEY',
      set: Boolean(env.QDRANT_API_KEY?.trim()),
      hint: 'Optional API key for authenticated Qdrant clusters',
      required: false,
    },
    {
      name: 'QDRANT_COLLECTION',
      set: Boolean(env.QDRANT_COLLECTION?.trim()),
      hint: 'Optional collection name (defaults to open_mercato_vectors)',
      required: false,
    },
    {
      name: 'QDRANT_DIMENSION',
      set: Boolean(env.QDRANT_DIMENSION?.trim()),
      hint: 'Optional collection vector dimension (defaults to 1536)',
      required: false,
    },
  ] as const
}

export function resolveQdrantSettingsFromEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, unknown> {
  const url = env.QDRANT_URL?.trim()
  const apiKey = env.QDRANT_API_KEY?.trim()
  const collection = env.QDRANT_COLLECTION?.trim()
  const rawDimension = env.QDRANT_DIMENSION?.trim()
  const rawDistance = env.QDRANT_DISTANCE?.trim()
  const rawTimeout = env.QDRANT_TIMEOUT_MS?.trim()

  const settings: Record<string, unknown> = {}
  if (url) settings.url = url
  if (apiKey) settings.apiKey = apiKey
  if (collection) settings.collection = collection
  if (rawDimension) {
    const parsed = Number(rawDimension)
    if (Number.isFinite(parsed)) settings.dimension = parsed
  }
  if (rawDistance) settings.distance = rawDistance
  if (rawTimeout) {
    const parsed = Number(rawTimeout)
    if (Number.isFinite(parsed)) settings.timeoutMs = parsed
  }
  return settings
}

export const vectorStoreProvider = Object.freeze({
  contractVersion: QDRANT_PROVIDER_CONTRACT_VERSION,
  id: QDRANT_PROVIDER_ID,
  driverId: 'qdrant' as const,
  label: QDRANT_PROVIDER_LABEL,
  edition: 'oss' as const,
  packageVersion: QDRANT_PROVIDER_VERSION,
  qualified: true,
  capabilities: QDRANT_CAPABILITIES,
  settingsSchema: qdrantProviderSettingsSchema,
  describeConfigFields: (_settings: unknown, env?: Record<string, string | undefined>) =>
    describeQdrantConfigFields(env),
  create(
    settings: QdrantProviderSettings,
    host: { env?: Record<string, string | undefined> } = {},
  ) {
    const driver: QdrantVectorDriver = createQdrantVectorDriver({
      url: settings.url,
      apiKey: settings.apiKey,
      collection: settings.collection,
      dimension: settings.dimension,
      distance: settings.distance,
      timeoutMs: settings.timeoutMs,
      healthCacheTtlMs: settings.healthCacheTtlMs,
    })

    return {
      contractVersion: QDRANT_PROVIDER_CONTRACT_VERSION,
      id: QDRANT_PROVIDER_ID,
      driverId: 'qdrant' as const,
      label: QDRANT_PROVIDER_LABEL,
      edition: 'oss' as const,
      packageVersion: QDRANT_PROVIDER_VERSION,
      capabilities: QDRANT_CAPABILITIES,
      driver,
      async getHealth(options?: { fresh?: boolean; timeoutMs?: number }) {
        const status = await driver.getStatus(options)
        return status.available
          ? { status: 'ready' as const, reasonCode: null }
          : { status: 'unavailable' as const, reasonCode: status.reason ?? 'store_unreachable' }
      },
      describeConfigFields: (env?: Record<string, string | undefined>) =>
        describeQdrantConfigFields(env ?? host.env),
      async close() {
        await driver.close()
      },
    }
  },
})

import { z } from 'zod'
import { getPgSessionConfig } from '@open-mercato/shared/lib/db/session'
import packageMetadata from '../package.json' with { type: 'json' }
import {
  PGVECTOR_EXTENSION_MISSING_CODES,
  PGVECTOR_EXTENSION_UNAVAILABLE_REASON,
  createPgVectorStoreAdapter,
  parsePgVectorJsonColumn,
  toPgVectorLiteral,
} from './adapter'
import type { PgVectorDriverListParams, PgVectorIndexEntry, PgVectorDriverRemoveOrphansParams, PgVectorPoolLike, PgVectorStoreDriver } from './types'

export {
  PGVECTOR_EXTENSION_MISSING_CODES,
  PGVECTOR_EXTENSION_UNAVAILABLE_REASON,
  createPgVectorStoreAdapter,
  parsePgVectorJsonColumn,
  toPgVectorLiteral,
}
export type * from './types'

export const PGVECTOR_PROVIDER_ID = 'open-mercato/pgvector' as const
export const PGVECTOR_PROVIDER_CONTRACT_VERSION = 1 as const
export const PGVECTOR_PROVIDER_LABEL = 'PostgreSQL (pgvector)' as const
export const PGVECTOR_PROVIDER_VERSION: string = packageMetadata.version

const IDENTIFIER_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*$/

export const pgVectorProviderSettingsSchema = z
  .object({
    connectionString: z.string().min(1).optional(),
    schema: z.string().regex(IDENTIFIER_REGEX).max(63).optional(),
    applicationSchema: z.string().regex(IDENTIFIER_REGEX).max(63).optional(),
    tableName: z.string().regex(IDENTIFIER_REGEX).max(49).optional(),
    migrationsTable: z.string().regex(IDENTIFIER_REGEX).max(63).optional(),
    dimension: z.number().int().min(1).max(16000).optional(),
    distanceMetric: z.enum(['cosine', 'euclidean', 'inner']).optional(),
    pool: z
      .custom<PgVectorPoolLike>(
        (value) =>
          typeof value === 'object'
          && value !== null
          && typeof (value as PgVectorPoolLike).query === 'function'
          && typeof (value as PgVectorPoolLike).connect === 'function'
          && typeof (value as PgVectorPoolLike).end === 'function',
      )
      .optional(),
  })
  .strict()

export type PgVectorProviderSettings = z.infer<typeof pgVectorProviderSettingsSchema>

export type PgVectorHostDriverLike = {
  readonly id: 'pgvector' | 'qdrant' | 'chromadb'
  readonly supportsIndexDocFilter?: boolean
  readonly supportsAccessTerms?: boolean
  ensureReady(): Promise<void>
  close?(): Promise<void>
  isHealthy?(): Promise<boolean>
  getStatus?(): Promise<{ available: boolean; reason?: string }>
  upsert: PgVectorStoreDriver['upsert']
  delete(entityId: string, recordId: string, tenantId: string): Promise<void>
  deleteForPrivacy?(entityId: string, recordId: string, tenantId: string): Promise<void>
  getChecksum(entityId: string, recordId: string, tenantId: string): Promise<string | null>
  purge?(entityId: string, tenantId: string, organizationId?: string | null): Promise<void>
  query: PgVectorStoreDriver['query']
  list?(params: PgVectorDriverListParams): Promise<Array<
    Pick<PgVectorIndexEntry, 'entityId' | 'recordId' | 'tenantId' | 'checksum' | 'resultTitle' | 'createdAt' | 'updatedAt'>
    & Partial<Omit<PgVectorIndexEntry, 'driverId' | 'score'>>
    & { driverId: PgVectorHostDriverLike['id']; score?: number | null }
  >>
  count?: PgVectorStoreDriver['count']
  removeOrphans?(params: PgVectorDriverRemoveOrphansParams): Promise<number | void>
  getTableDimension?(): Promise<number | null>
  recreateWithDimension?(newDimension: number): Promise<void>
}

export type PgVectorProviderHostContext = {
  readonly env?: Record<string, string | undefined>
  readonly createPgVectorHostDriver?: (
    settings: Record<string, unknown>,
  ) => Promise<PgVectorHostDriverLike> | PgVectorHostDriverLike
  readonly logger?: {
    warn?(message: string, meta?: Record<string, unknown>): void
  }
}

export function describePgVectorConfigFields(
  env: Record<string, string | undefined> = process.env,
) {
  return [
    {
      name: 'DATABASE_URL',
      set: Boolean(env.DATABASE_URL?.trim()),
      hint: 'PostgreSQL connection string with the pgvector extension installed',
      required: true,
    },
    {
      name: 'SEARCH_PGVECTOR_SCHEMA',
      set: Boolean(env.SEARCH_PGVECTOR_SCHEMA?.trim()),
      hint: 'Optional schema for vector_search storage (defaults to public)',
      required: false,
    },
    {
      name: 'SEARCH_PGVECTOR_DIMENSION',
      set: Boolean(env.SEARCH_PGVECTOR_DIMENSION?.trim()),
      hint: 'Optional expected embedding vector dimension (defaults to 1536)',
      required: false,
    },
  ] as const
}

function sanitizePgVectorReasonCode(reason?: string): string {
  const lower = (reason ?? '').toLowerCase()
  if (lower.includes('extension') && lower.includes('vector')) {
    return 'pgvector_extension_missing'
  }
  if (lower.includes('timeout')) return 'timeout'
  return 'store_unreachable'
}

export const PGVECTOR_CAPABILITIES = Object.freeze({
  indexDocFilter: true,
  accessTerms: true,
  list: true,
  count: true,
  purge: true,
  removeOrphans: true,
  tableDimension: true,
  deleteForPrivacy: true,
})

function quoteIdent(value: string): string {
  if (!IDENTIFIER_REGEX.test(value) || Buffer.byteLength(value) > 63) {
    throw new Error('[internal] Invalid pgvector storage identifier')
  }
  return `"${value}"`
}

async function createStandaloneAdapter(
  settings: PgVectorProviderSettings,
  host?: PgVectorProviderHostContext,
): Promise<PgVectorStoreDriver> {
  const env = host?.env ?? process.env
  const schema = settings.schema ?? env.SEARCH_PGVECTOR_SCHEMA ?? 'public'
  const tableName = settings.tableName ?? env.SEARCH_PGVECTOR_TABLE ?? 'vector_search'
  const migrationsTable =
    settings.migrationsTable ?? env.SEARCH_PGVECTOR_MIGRATIONS_TABLE ?? 'vector_search_migrations'
  const dimension = settings.dimension ?? Number(env.SEARCH_PGVECTOR_DIMENSION ?? 1536)
  const metric = (settings.distanceMetric ?? env.SEARCH_PGVECTOR_DISTANCE_METRIC ?? 'cosine') as
    | 'cosine'
    | 'euclidean'
    | 'inner'

  let pool: PgVectorPoolLike
  let ownsPool = false
  if (settings.pool) {
    pool = settings.pool
    ownsPool = false
  } else {
    const connectionString = settings.connectionString ?? env.DATABASE_URL
    if (!connectionString) {
      throw new Error('[vector.pgvector] DATABASE_URL is not configured')
    }
    const { Pool } = await import('pg')
    pool = new Pool({ connectionString, ...getPgSessionConfig(env) }) as unknown as PgVectorPoolLike
    ownsPool = true
  }

  return createPgVectorStoreAdapter({
    pool,
    ownsPool,
    storage: {
      schema,
      tableName,
      tableIdent: `${quoteIdent(schema)}.${quoteIdent(tableName)}`,
      migrationsIdent: `${quoteIdent(schema)}.${quoteIdent(migrationsTable)}`,
      dimension,
      distanceMetric: metric,
    },
    warn: (message) => host?.logger?.warn?.(message),
    supportsIndexDocFilter: false,
    supportsAccessTerms: false,
  })
}

export const vectorStoreProvider = Object.freeze({
  contractVersion: PGVECTOR_PROVIDER_CONTRACT_VERSION,
  id: PGVECTOR_PROVIDER_ID,
  driverId: 'pgvector' as const,
  label: PGVECTOR_PROVIDER_LABEL,
  edition: 'oss' as const,
  packageVersion: PGVECTOR_PROVIDER_VERSION,
  qualified: true,
  capabilities: PGVECTOR_CAPABILITIES,
  settingsSchema: pgVectorProviderSettingsSchema,
  describeConfigFields: (_settings: unknown, env?: Record<string, string | undefined>) =>
    describePgVectorConfigFields(env),
  async create(settings: PgVectorProviderSettings, host: PgVectorProviderHostContext = {}) {
    const driver: PgVectorHostDriverLike = host.createPgVectorHostDriver
      ? await host.createPgVectorHostDriver(settings)
      : await createStandaloneAdapter(settings, host)

    const capabilities = Object.freeze({
      indexDocFilter: driver.supportsIndexDocFilter === true,
      accessTerms: driver.supportsAccessTerms === true,
      list: typeof driver.list === 'function',
      count: typeof driver.count === 'function',
      purge: typeof driver.purge === 'function',
      removeOrphans: typeof driver.removeOrphans === 'function',
      tableDimension: typeof driver.getTableDimension === 'function',
      deleteForPrivacy: typeof driver.deleteForPrivacy === 'function',
    })

    return {
      contractVersion: PGVECTOR_PROVIDER_CONTRACT_VERSION,
      id: PGVECTOR_PROVIDER_ID,
      driverId: 'pgvector' as const,
      label: PGVECTOR_PROVIDER_LABEL,
      edition: 'oss' as const,
      packageVersion: PGVECTOR_PROVIDER_VERSION,
      capabilities,
      driver,
      async getHealth() {
        try {
          if (typeof driver.getStatus === 'function') {
            const status = await driver.getStatus()
            return status.available
              ? { status: 'ready' as const, reasonCode: null }
              : {
                  status: 'unavailable' as const,
                  reasonCode: sanitizePgVectorReasonCode(status.reason),
                }
          }
          if (typeof driver.isHealthy === 'function') {
            const healthy = await driver.isHealthy()
            return healthy
              ? { status: 'ready' as const, reasonCode: null }
              : { status: 'unavailable' as const, reasonCode: 'store_unreachable' }
          }
          return { status: 'ready' as const, reasonCode: null }
        } catch (error) {
          return {
            status: 'unavailable' as const,
            reasonCode: sanitizePgVectorReasonCode(
              error instanceof Error ? error.message : String(error),
            ),
          }
        }
      },
      describeConfigFields: (env?: Record<string, string | undefined>) =>
        describePgVectorConfigFields(env ?? host.env),
      async close() {
        await driver.close?.()
      },
    }
  },
})

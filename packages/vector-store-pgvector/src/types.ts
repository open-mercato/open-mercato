import type { z } from 'zod'
import type { linksSchema, presenterSchema } from './presentation'

export type PgVectorQueryResult<T> = {
  rows: T[]
  rowCount?: number | null
}

export type PgVectorPoolClientLike = {
  query<T = unknown>(text: string, params?: unknown[]): Promise<PgVectorQueryResult<T>>
  release(): void
}

export type PgVectorPoolLike = {
  connect(): Promise<PgVectorPoolClientLike>
  query<T = unknown>(text: string, params?: unknown[]): Promise<PgVectorQueryResult<T>>
  end(): Promise<void>
}

export type PgVectorDistanceMetric = 'cosine' | 'euclidean' | 'inner'

export type PgVectorAdapterStorage = {
  readonly schema: string
  readonly tableName: string
  readonly tableIdent: string
  readonly migrationsIdent: string
  readonly dimension: number
  readonly distanceMetric: PgVectorDistanceMetric
}

export type PgVectorCompiledSqlClause = {
  readonly sql: string
  readonly parameters: readonly unknown[]
}

export type PgVectorQueryClauseBuilder = (input: {
  tableName: string
  tenantId: string
  nextParamIndex: number
  indexDocFilter?: unknown
  accessRestrictions?: unknown
}) => Promise<{
  sourceScopeClause: PgVectorCompiledSqlClause
  indexDocClause: PgVectorCompiledSqlClause | null
  accessClause: PgVectorCompiledSqlClause | null
}>

export type PgVectorStoreAdapterOptions = {
  readonly pool: PgVectorPoolLike
  readonly ownsPool?: boolean
  readonly storage: PgVectorAdapterStorage
  readonly isValidateMode?: () => boolean
  readonly ensurePoolReady?: () => Promise<void>
  readonly provisionStorage?: (client: PgVectorPoolClientLike) => Promise<void>
  readonly validateStorage?: (client: PgVectorPoolClientLike) => Promise<void>
  readonly buildQueryClauses?: PgVectorQueryClauseBuilder
  readonly onClose?: () => Promise<void> | void
  readonly warn?: (message: string) => void
  readonly supportsIndexDocFilter?: boolean
  readonly supportsAccessTerms?: boolean
}

export type PgVectorDriverStatus = {
  available: boolean
  reason?: string
}

export type PgVectorDriverDocument = {
  entityId: string
  recordId: string
  tenantId: string
  organizationId?: string | null
  checksum: string
  embedding: number[]
  url?: string | null
  presenter?: unknown | null
  links?: unknown[] | null
  payload?: Record<string, unknown> | null
  driverId: 'pgvector' | 'qdrant' | 'chromadb'
  resultTitle: string
  resultSubtitle?: string | null
  resultIcon?: string | null
  resultBadge?: string | null
  resultSnapshot?: string | null
  primaryLinkHref?: string | null
  primaryLinkLabel?: string | null
}

export type PgVectorDriverQuery = {
  vector: number[]
  limit?: number
  filter?: {
    entityIds?: string[]
    organizationId?: string | null
    organizationIds?: string[] | null
    tenantId: string
    indexDocFilter?: unknown
    accessRestrictions?: unknown
  }
}

export type PgVectorDriverQueryResult = {
  entityId: string
  recordId: string
  organizationId?: string | null
  score: number
  checksum: string
  url?: string | null
  presenter?: z.infer<typeof presenterSchema> | null
  links?: z.infer<typeof linksSchema> | null
  payload?: Record<string, unknown> | null
  resultTitle: string
  resultSubtitle?: string | null
  resultIcon?: string | null
  resultBadge?: string | null
  resultSnapshot?: string | null
  primaryLinkHref?: string | null
  primaryLinkLabel?: string | null
}

export type PgVectorDriverListParams = {
  tenantId: string
  organizationId?: string | null
  organizationIds?: string[] | null
  entityId?: string
  limit?: number
  offset?: number
  orderBy?: 'created' | 'updated'
  entityAccess?: Array<{ organizationId: string | null; entityIds: string[] | null }>
}

export type PgVectorDriverCountParams = {
  tenantId: string
  organizationId?: string | null
  entityId?: string
}

export type PgVectorDriverRemoveOrphansParams = {
  entityId: string
  tenantId?: string | null
  organizationId?: string | null
  olderThan: Date
}

export type PgVectorIndexEntry = {
  entityId: string
  recordId: string
  driverId: 'pgvector'
  tenantId: string
  organizationId: string | null
  checksum: string
  url: string | null
  presenter: z.infer<typeof presenterSchema> | null
  links: z.infer<typeof linksSchema> | null
  payload: Record<string, unknown> | null
  metadata: Record<string, unknown> | null
  resultTitle: string
  resultSubtitle: string | null
  resultIcon: string | null
  resultBadge: string | null
  resultSnapshot: string | null
  primaryLinkHref: string | null
  primaryLinkLabel: string | null
  createdAt: string
  updatedAt: string
  score: null
}

export type PgVectorStoreDriver = {
  readonly id: 'pgvector'
  readonly supportsIndexDocFilter: boolean
  readonly supportsAccessTerms: boolean
  ensureReady(): Promise<void>
  close(): Promise<void>
  isHealthy(): Promise<boolean>
  getStatus(): Promise<PgVectorDriverStatus>
  upsert(doc: PgVectorDriverDocument): Promise<void>
  delete(entityId: string, recordId: string, tenantId: string): Promise<void>
  deleteForPrivacy(entityId: string, recordId: string, tenantId: string): Promise<void>
  getChecksum(entityId: string, recordId: string, tenantId: string): Promise<string | null>
  purge(entityId: string, tenantId: string, organizationId?: string | null): Promise<void>
  query(input: PgVectorDriverQuery): Promise<PgVectorDriverQueryResult[]>
  list(params: PgVectorDriverListParams): Promise<PgVectorIndexEntry[]>
  count(params: PgVectorDriverCountParams): Promise<number>
  removeOrphans(params: PgVectorDriverRemoveOrphansParams): Promise<number>
  getTableDimension(): Promise<number | null>
  recreateWithDimension(newDimension: number): Promise<void>
}

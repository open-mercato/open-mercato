import { linksSchema, presenterSchema } from './presentation'
import type {
  PgVectorDriverCountParams,
  PgVectorDriverDocument,
  PgVectorDriverListParams,
  PgVectorDriverQuery,
  PgVectorDriverQueryResult,
  PgVectorDriverRemoveOrphansParams,
  PgVectorDriverStatus,
  PgVectorIndexEntry,
  PgVectorPoolClientLike,
  PgVectorPoolLike,
  PgVectorStoreAdapterOptions,
  PgVectorStoreDriver,
} from './types'

const DRIVER_ID = 'pgvector' as const

// `undefined_file` is what Postgres raises for `extension "vector" is not available`
// (the pgvector shared library is not installed on the server); `feature_not_supported`
// covers managed providers that refuse the extension outright, and `undefined_object`
// the case where the extension record is missing.
export const PGVECTOR_EXTENSION_MISSING_CODES = new Set(['58P01', '0A000', '42704'])
export const PGVECTOR_EXTENSION_UNAVAILABLE_REASON =
  'extension "vector" is not available on this PostgreSQL server'
// Re-probe occasionally so installing pgvector recovers without restarting the process.
const UNAVAILABLE_RECHECK_MS = 60_000

export function toPgVectorLiteral(values: number[]): string {
  const formatted = values.map((value) => {
    if (!Number.isFinite(value)) return '0'
    const rounded = Math.fround(value)
    return Number.isInteger(rounded) ? `${rounded}.0` : `${rounded}`
  })
  return `[${formatted.join(',')}]`
}

export function parsePgVectorJsonColumn<T>(value: unknown): T | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T
    } catch {
      return value as unknown as T
    }
  }
  if (typeof value === 'object') {
    return value as T
  }
  return null
}

async function withClient<T>(
  pool: PgVectorPoolLike,
  fn: (client: PgVectorPoolClientLike) => Promise<T>,
): Promise<T> {
  const client = await pool.connect()
  try {
    return await fn(client)
  } finally {
    client.release()
  }
}

export function createPgVectorStoreAdapter(options: PgVectorStoreAdapterOptions): PgVectorStoreDriver {
  const { pool, storage } = options
  const { tableName, tableIdent } = storage
  const ownsPool = options.ownsPool === true
  const isValidateMode = options.isValidateMode ?? (() => false)

  let closed = false
  let ready: Promise<void> | null = null
  let status: { value: PgVectorDriverStatus; at: number } | null = null
  let reportedReason: string | null = null

  const close = async () => {
    if (closed) return
    closed = true
    ready = null
    if (options.onClose) {
      await options.onClose()
      return
    }
    if (ownsPool) {
      await pool.end()
    }
  }

  const ensurePoolReady = async () => {
    if (closed) throw new Error('[internal] Pgvector driver is closed')
    if (options.ensurePoolReady) {
      await options.ensurePoolReady()
    }
  }

  const cacheStatus = (value: PgVectorDriverStatus): PgVectorDriverStatus => {
    status = { value, at: Date.now() }
    if (value.available) {
      reportedReason = null
    } else if (value.reason && value.reason !== reportedReason) {
      reportedReason = value.reason
      options.warn?.(
        `vector store unavailable — skipping vector indexing and search (${value.reason})`,
      )
    }
    return value
  }

  const markExtensionMissing = () => {
    cacheStatus({ available: false, reason: PGVECTOR_EXTENSION_UNAVAILABLE_REASON })
  }

  const readCachedStatus = (): PgVectorDriverStatus | null => {
    if (!status) return null
    return Date.now() - status.at < UNAVAILABLE_RECHECK_MS ? status.value : null
  }

  const ensureReady = async () => {
    await ensurePoolReady()
    const cached = readCachedStatus()
    if (cached && !cached.available) {
      throw new Error(`[vector.pgvector] ${cached.reason ?? 'vector store unavailable'}`)
    }
    if (!ready) {
      ready = withClient(pool, async (client) => {
        if (isValidateMode()) {
          await options.validateStorage?.(client)
        } else {
          await options.provisionStorage?.(client)
        }
      })
        .then(() => {
          cacheStatus({ available: true })
        })
        .catch(async (err) => {
          ready = null
          const pgError = err as { code?: string; message?: string }
          if (
            pgError?.code
            && PGVECTOR_EXTENSION_MISSING_CODES.has(pgError.code)
            && /\bvector\b/.test(pgError.message ?? '')
          ) {
            markExtensionMissing()
          }
          if (isValidateMode()) await close()
          throw err
        })
    }
    return ready
  }

  const getStatus = async (): Promise<PgVectorDriverStatus> => {
    await ensurePoolReady()
    if (isValidateMode()) {
      await ensureReady()
      return { available: true }
    }
    const cached = readCachedStatus()
    if (cached) return cached
    try {
      const res = await pool.query<{ installed: boolean; installable: boolean }>(
        `SELECT
           EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') AS installed,
           EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') AS installable`,
      )
      const row = res.rows[0]
      if (row?.installed || row?.installable) return cacheStatus({ available: true })
      return cacheStatus({ available: false, reason: PGVECTOR_EXTENSION_UNAVAILABLE_REASON })
    } catch {
      return { available: true }
    }
  }

  const isHealthy = async (): Promise<boolean> => (await getStatus()).available

  const upsert = async (doc: PgVectorDriverDocument) => {
    await ensureReady()
    const vectorLiteral = toPgVectorLiteral(doc.embedding)
    await pool.query(
      `
        INSERT INTO ${tableIdent} (
          driver_id, entity_id, record_id, tenant_id, organization_id, checksum,
          embedding, url, presenter, links, payload,
          result_title, result_subtitle, result_icon, result_badge, result_snapshot,
          primary_link_href, primary_link_label,
          created_at, updated_at
        )
        VALUES (
          $1, $2, $3, $4::uuid, $5::uuid, $6, $7::vector, $8, $9::jsonb, $10::jsonb, $11::jsonb,
          $12, $13, $14, $15, $16, $17, $18,
          now(), now()
        )
        ON CONFLICT (driver_id, entity_id, record_id, tenant_id)
        DO UPDATE SET
          organization_id = EXCLUDED.organization_id,
          checksum = EXCLUDED.checksum,
          embedding = EXCLUDED.embedding,
          url = EXCLUDED.url,
          presenter = EXCLUDED.presenter,
          links = EXCLUDED.links,
          payload = EXCLUDED.payload,
          result_title = EXCLUDED.result_title,
          result_subtitle = EXCLUDED.result_subtitle,
          result_icon = EXCLUDED.result_icon,
          result_badge = EXCLUDED.result_badge,
          result_snapshot = EXCLUDED.result_snapshot,
          primary_link_href = EXCLUDED.primary_link_href,
          primary_link_label = EXCLUDED.primary_link_label,
          updated_at = now()
      `,
      [
        doc.driverId ?? DRIVER_ID,
        doc.entityId,
        doc.recordId,
        doc.tenantId,
        doc.organizationId ?? null,
        doc.checksum,
        vectorLiteral,
        doc.url ?? null,
        doc.presenter ? JSON.stringify(doc.presenter) : null,
        doc.links ? JSON.stringify(doc.links) : null,
        doc.payload ? JSON.stringify(doc.payload) : null,
        doc.resultTitle,
        doc.resultSubtitle ?? null,
        doc.resultIcon ?? null,
        doc.resultBadge ?? null,
        doc.resultSnapshot ?? null,
        doc.primaryLinkHref ?? null,
        doc.primaryLinkLabel ?? null,
      ],
    )
  }

  const deleteRow = async (entityId: string, recordId: string, tenantId: string) => {
    await pool.query(
      `DELETE FROM ${tableIdent} WHERE driver_id = $1 AND entity_id = $2 AND record_id = $3 AND tenant_id = $4::uuid`,
      [DRIVER_ID, entityId, recordId, tenantId],
    )
  }

  const remove = async (entityId: string, recordId: string, tenantId: string) => {
    await ensureReady()
    await deleteRow(entityId, recordId, tenantId)
  }

  const deleteForPrivacy = async (entityId: string, recordId: string, tenantId: string) => {
    await ensurePoolReady()
    try {
      await deleteRow(entityId, recordId, tenantId)
    } catch (error) {
      if ((error as { code?: string })?.code !== '42P01') throw error
      const { rows } = await pool.query<{ absent: boolean }>(
        'SELECT to_regclass($1) IS NULL AS absent',
        [tableIdent],
      )
      if (rows[0]?.absent !== true) throw error
    }
  }

  const getChecksum = async (
    entityId: string,
    recordId: string,
    tenantId: string,
  ): Promise<string | null> => {
    await ensureReady()
    const res = await pool.query<{ checksum: string }>(
      `SELECT checksum FROM ${tableIdent} WHERE driver_id = $1 AND entity_id = $2 AND record_id = $3 AND tenant_id = $4::uuid`,
      [DRIVER_ID, entityId, recordId, tenantId],
    )
    return res.rowCount ? res.rows[0].checksum : null
  }

  const purge = async (entityId: string, tenantId: string, organizationId?: string | null) => {
    await ensureReady()
    const normalizedOrganizationId =
      typeof organizationId === 'string' && organizationId.trim().length > 0
        ? organizationId.trim()
        : null
    const conditions = ['driver_id = $1', 'entity_id = $2', 'tenant_id = $3::uuid']
    const values: unknown[] = [DRIVER_ID, entityId, tenantId]
    if (normalizedOrganizationId !== null) {
      conditions.push('organization_id = $4::uuid')
      values.push(normalizedOrganizationId)
    }
    await pool.query(`DELETE FROM ${tableIdent} WHERE ${conditions.join(' AND ')}`, values)
  }

  const query = async (input: PgVectorDriverQuery): Promise<PgVectorDriverQueryResult[]> => {
    await ensureReady()
    const vectorLiteral = toPgVectorLiteral(input.vector)
    const filter = input.filter ?? { tenantId: '' }
    const normalizedOrganizationId =
      typeof filter.organizationId === 'string' && filter.organizationId.trim().length > 0
        ? filter.organizationId.trim()
        : null
    const normalizedOrganizationIds = normalizedOrganizationId
      ? [normalizedOrganizationId]
      : Array.isArray(filter.organizationIds)
        ? Array.from(
            new Set(
              filter.organizationIds
                .map((value) => (typeof value === 'string' ? value.trim() : ''))
                .filter((value) => value.length > 0),
            ),
          )
        : null
    if (normalizedOrganizationIds && normalizedOrganizationIds.length === 0) {
      return []
    }

    const params: unknown[] = [
      vectorLiteral,
      DRIVER_ID,
      filter.tenantId,
      normalizedOrganizationIds,
      Array.isArray(filter.entityIds) && filter.entityIds.length ? filter.entityIds : null,
      input.limit ?? 20,
    ]

    let sourceScopeSql = 'TRUE'
    let indexDocSql = ''
    let accessSql = ''
    if (options.buildQueryClauses) {
      const clauses = await options.buildQueryClauses({
        tableName,
        tenantId: filter.tenantId,
        nextParamIndex: params.length + 1,
        indexDocFilter: filter.indexDocFilter,
        accessRestrictions: filter.accessRestrictions,
      })
      sourceScopeSql = clauses.sourceScopeClause.sql
      params.push(...clauses.sourceScopeClause.parameters)
      if (clauses.indexDocClause) {
        indexDocSql = `AND ${clauses.indexDocClause.sql}`
        params.push(...clauses.indexDocClause.parameters)
      }
      if (clauses.accessClause) {
        accessSql = `AND ${clauses.accessClause.sql}`
        params.push(...clauses.accessClause.parameters)
      }
    }

    const distanceOperator =
      storage.distanceMetric === 'euclidean'
        ? '<->'
        : storage.distanceMetric === 'inner'
          ? '<#>'
          : '<=>'

    const res = await pool.query<{
      entity_id: string
      record_id: string
      organization_id: string | null
      checksum: string
      url: string | null
      presenter: string | null
      links: string | null
      payload: string | null
      result_title: string | null
      result_subtitle: string | null
      result_icon: string | null
      result_badge: string | null
      result_snapshot: string | null
      primary_link_href: string | null
      primary_link_label: string | null
      distance: number
    }>(
      `
        SELECT
          entity_id,
          record_id,
          organization_id,
          checksum,
          url,
          presenter,
          links,
          payload,
          result_title,
          result_subtitle,
          result_icon,
          result_badge,
          result_snapshot,
          primary_link_href,
          primary_link_label,
          embedding ${distanceOperator} $1::vector AS distance
        FROM ${tableIdent}
        WHERE driver_id = $2
          AND tenant_id = $3::uuid
          AND ($4::uuid[] IS NULL OR organization_id = ANY($4::uuid[]))
          AND (
            $5::text[] IS NULL OR entity_id = ANY($5::text[])
          )
          AND ${sourceScopeSql}
          ${indexDocSql}
          ${accessSql}
        ORDER BY embedding ${distanceOperator} $1::vector
        LIMIT $6
      `,
      params,
    )
    return res.rows.map<PgVectorDriverQueryResult>((row) => {
      const distance = typeof row.distance === 'number' ? row.distance : Number(row.distance || 1)
      const score = 1 - distance
      return {
        entityId: row.entity_id,
        recordId: row.record_id,
        organizationId: row.organization_id ?? null,
        checksum: row.checksum,
        url: row.url ?? null,
        presenter: presenterSchema.safeParse(parsePgVectorJsonColumn(row.presenter)).data ?? null,
        links: linksSchema.safeParse(parsePgVectorJsonColumn(row.links)).data ?? null,
        payload: parsePgVectorJsonColumn<Record<string, unknown>>(row.payload),
        resultTitle: row.result_title ?? '',
        resultSubtitle: row.result_subtitle ?? null,
        resultIcon: row.result_icon ?? null,
        resultBadge: row.result_badge ?? null,
        resultSnapshot: row.result_snapshot ?? null,
        primaryLinkHref: row.primary_link_href ?? null,
        primaryLinkLabel: row.primary_link_label ?? null,
        score,
      }
    })
  }

  const list = async (params: PgVectorDriverListParams): Promise<PgVectorIndexEntry[]> => {
    await ensureReady()
    const limit = Math.max(1, Math.min(params.limit ?? 50, 200))
    const offset = Math.max(0, params.offset ?? 0)
    const orderColumn = params.orderBy === 'created' ? 'created_at' : 'updated_at'
    const conditions: string[] = ['driver_id = $1', 'tenant_id = $2::uuid']
    const values: unknown[] = [DRIVER_ID, params.tenantId]
    let nextParam = 3

    const normalizedOrganizationId =
      typeof params.organizationId === 'string' && params.organizationId.trim().length > 0
        ? params.organizationId.trim()
        : null
    const normalizedOrganizationIds =
      normalizedOrganizationId === null && Array.isArray(params.organizationIds)
        ? Array.from(
            new Set(
              params.organizationIds
                .map((value) => (typeof value === 'string' ? value.trim() : ''))
                .filter((value) => value.length > 0),
            ),
          )
        : null
    if (normalizedOrganizationIds && normalizedOrganizationIds.length === 0) {
      return []
    }
    if (normalizedOrganizationId !== null) {
      conditions.push(`organization_id = $${nextParam}::uuid`)
      values.push(normalizedOrganizationId)
      nextParam += 1
    } else if (normalizedOrganizationIds) {
      conditions.push(`organization_id = ANY($${nextParam}::uuid[])`)
      values.push(normalizedOrganizationIds)
      nextParam += 1
    }

    if (params.entityId) {
      conditions.push(`entity_id = $${nextParam}::text`)
      values.push(params.entityId)
      nextParam += 1
    }

    if (params.entityAccess) {
      if (!params.entityAccess.length) return []
      conditions.push(`EXISTS (
            SELECT 1
            FROM jsonb_to_recordset($${nextParam}::jsonb) AS access("organizationId" uuid, "entityIds" text[])
            WHERE (access."organizationId" IS NULL OR access."organizationId" = organization_id)
              AND (access."entityIds" IS NULL OR entity_id = ANY(access."entityIds"))
          )`)
      values.push(JSON.stringify(params.entityAccess))
      nextParam += 1
    }

    const limitParam = nextParam
    const offsetParam = nextParam + 1
    values.push(limit, offset)

    const sql = `
        SELECT
          entity_id,
          record_id,
          tenant_id,
          organization_id,
          checksum,
          url,
          presenter,
          links,
          payload,
          result_title,
          result_subtitle,
          result_icon,
          result_badge,
          result_snapshot,
          primary_link_href,
          primary_link_label,
          created_at,
          updated_at
        FROM ${tableIdent}
        WHERE ${conditions.join('\n          AND ')}
        ORDER BY ${orderColumn} DESC
        LIMIT $${limitParam} OFFSET $${offsetParam}
      `

    const res = await pool.query<{
      entity_id: string
      record_id: string
      tenant_id: string
      organization_id: string | null
      checksum: string
      url: string | null
      presenter: string | null
      links: string | null
      payload: string | null
      result_title: string | null
      result_subtitle: string | null
      result_icon: string | null
      result_badge: string | null
      result_snapshot: string | null
      primary_link_href: string | null
      primary_link_label: string | null
      created_at: Date | string
      updated_at: Date | string
    }>(sql, values)
    return res.rows.map<PgVectorIndexEntry>((row) => {
      const presenter = presenterSchema.safeParse(parsePgVectorJsonColumn(row.presenter)).data ?? null
      const links = linksSchema.safeParse(parsePgVectorJsonColumn(row.links)).data ?? null
      const payload = parsePgVectorJsonColumn<Record<string, unknown>>(row.payload)
      const createdAt =
        row.created_at instanceof Date
          ? row.created_at.toISOString()
          : new Date(row.created_at ?? Date.now()).toISOString()
      const updatedAt =
        row.updated_at instanceof Date
          ? row.updated_at.toISOString()
          : new Date(row.updated_at ?? Date.now()).toISOString()
      return {
        entityId: row.entity_id,
        recordId: row.record_id,
        driverId: DRIVER_ID,
        tenantId: row.tenant_id,
        organizationId: row.organization_id ?? null,
        checksum: row.checksum,
        url: row.url ?? null,
        presenter,
        links,
        payload,
        metadata: payload,
        resultTitle: row.result_title ?? '',
        resultSubtitle: row.result_subtitle ?? null,
        resultIcon: row.result_icon ?? null,
        resultBadge: row.result_badge ?? null,
        resultSnapshot: row.result_snapshot ?? null,
        primaryLinkHref: row.primary_link_href ?? null,
        primaryLinkLabel: row.primary_link_label ?? null,
        createdAt,
        updatedAt,
        score: null,
      }
    })
  }

  const count = async (params: PgVectorDriverCountParams): Promise<number> => {
    await ensureReady()
    const conditions: string[] = ['driver_id = $1', 'tenant_id = $2::uuid']
    const values: unknown[] = [DRIVER_ID, params.tenantId]
    let nextParam = 3

    const normalizedOrganizationId =
      typeof params.organizationId === 'string' && params.organizationId.trim().length > 0
        ? params.organizationId.trim()
        : null
    if (normalizedOrganizationId !== null) {
      conditions.push(`organization_id = $${nextParam}::uuid`)
      values.push(normalizedOrganizationId)
      nextParam += 1
    }
    if (params.entityId) {
      conditions.push(`entity_id = $${nextParam}::text`)
      values.push(params.entityId)
      nextParam += 1
    }

    const sql = `
        SELECT count(*)::bigint AS total
        FROM ${tableIdent}
        WHERE ${conditions.join('\n          AND ')}
      `
    const res = await pool.query<{ total: string }>(sql, values)
    const raw = res.rows?.[0]?.total
    if (!raw) return 0
    const parsed = Number(raw)
    return Number.isFinite(parsed) ? parsed : 0
  }

  const removeOrphans = async (params: PgVectorDriverRemoveOrphansParams): Promise<number> => {
    await ensureReady()
    const conditions: string[] = [
      'driver_id = $1',
      'entity_id = $2',
      'updated_at < $3::timestamptz',
    ]
    const values: unknown[] = [
      DRIVER_ID,
      params.entityId,
      (params.olderThan instanceof Date ? params.olderThan : new Date(params.olderThan)).toISOString(),
    ]
    let nextParam = 4

    if (params.tenantId !== undefined) {
      conditions.push(`tenant_id is not distinct from $${nextParam}::uuid`)
      values.push(params.tenantId)
      nextParam += 1
    }

    if (params.organizationId !== undefined) {
      conditions.push(`organization_id is not distinct from $${nextParam}::uuid`)
      values.push(params.organizationId)
      nextParam += 1
    }

    const sql = `
        DELETE FROM ${tableIdent}
        WHERE ${conditions.join('\n          AND ')}
      `
    const res = await pool.query(sql, values)
    return res.rowCount ?? 0
  }

  const getTableDimension = async (): Promise<number | null> => {
    if (closed) throw new Error('[internal] Pgvector driver is closed')
    if (isValidateMode()) await ensureReady()
    else await ensurePoolReady()
    try {
      const res = await pool.query<{ atttypmod: number }>(
        `SELECT a.atttypmod
         FROM pg_attribute a
         WHERE a.attrelid = to_regclass($1)
         AND a.attname = 'embedding'
         AND a.atttypmod > 0`,
        [tableIdent],
      )
      if (res.rows.length > 0 && res.rows[0].atttypmod > 0) {
        return res.rows[0].atttypmod
      }
      return null
    } catch {
      return null
    }
  }

  const recreateWithDimension = async (newDimension: number): Promise<void> => {
    const currentDimension = await getTableDimension()
    if (newDimension !== (currentDimension ?? storage.dimension)) {
      if (isValidateMode()) {
        throw new Error(
          '[internal] Pgvector dimension changes require maintenance storage provisioning',
        )
      }
      throw new Error(
        '[internal] Changing the shared vector index dimension requires an operator-managed migration',
      )
    }
    await ensureReady()
  }

  return {
    id: DRIVER_ID,
    supportsIndexDocFilter: options.supportsIndexDocFilter ?? false,
    supportsAccessTerms: options.supportsAccessTerms ?? false,
    ensureReady,
    close,
    isHealthy,
    getStatus,
    upsert,
    delete: remove,
    deleteForPrivacy,
    getChecksum,
    purge,
    query,
    list,
    count,
    removeOrphans,
    getTableDimension,
    recreateWithDimension,
  }
}

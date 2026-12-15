/**
 * Internal helper for batched cleanup of legacy credential-bearing command replay
 * envelopes in `action_logs`.
 *
 * See `.ai/specs/GDPR/2026-11-16-audit-snapshot-redaction.md` (§4).
 *
 * This helper is strictly additive and never runs automatically; it is intended
 * for disposable-fixture tests and a future maintainer-approved migration under
 * the `BACKWARD_COMPATIBILITY.md` Emergency Security Exception.
 */

export const CREDENTIAL_HISTORY_RESOURCE_KINDS = [
  'security.profile',
  'checkout.link',
  'checkout.template',
  'devices.user_device',
  'cart.cart_merge_log',
  'auth.user',
] as const

export type CredentialHistoryResourceKind = (typeof CREDENTIAL_HISTORY_RESOURCE_KINDS)[number]

export const DEFAULT_CREDENTIAL_HISTORY_BATCH_SIZE = 1000

const MAX_CREDENTIAL_HISTORY_BATCH_SIZE = 10_000

/**
 * SQL executor compatible with MikroORM's `Migration.execute(sql, params)`
 * (`?` parameter placeholders, returning row arrays) as well as thin wrappers
 * around `pg.Client.query` (which may return `{ rows, rowCount }`).
 */
export type CredentialHistorySqlExecutor = (
  sql: string,
  params?: readonly unknown[],
) => Promise<unknown>

export type StripCredentialHistoryOptions = {
  /**
   * Optional tenant partition.
   * - Omit (`undefined`) to discover every distinct `tenant_id` (including `null`)
   *   having unstripped rows of the affected resource kinds.
   * - Pass a tenant UUID string to strip only that tenant.
   * - Pass `null` to strip only rows with `tenant_id IS NULL`.
   */
  tenantId?: string | null
  /** Maximum rows per self-committing UPDATE batch (default 1000). */
  batchSize?: number
}

export type StripCredentialHistoryResult = {
  tenantsProcessed: number
  batches: number
  stripped: number
}

export type PgLikeQueryClient = {
  query<T = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>
}

function normalizeBatchSize(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_CREDENTIAL_HISTORY_BATCH_SIZE
  if (!Number.isFinite(raw)) return DEFAULT_CREDENTIAL_HISTORY_BATCH_SIZE
  return Math.min(Math.max(Math.trunc(raw), 1), MAX_CREDENTIAL_HISTORY_BATCH_SIZE)
}

function extractRows(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) {
    return result.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object')
  }
  if (result && typeof result === 'object' && Array.isArray((result as { rows?: unknown }).rows)) {
    return ((result as { rows: unknown[] }).rows).filter(
      (row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object',
    )
  }
  return []
}

function extractAffectedCount(result: unknown): number {
  const rows = extractRows(result)
  if (rows.length > 0) return rows.length
  if (result && typeof result === 'object') {
    const rowCount = (result as { rowCount?: unknown }).rowCount
    if (typeof rowCount === 'number' && Number.isFinite(rowCount) && rowCount >= 0) {
      return rowCount
    }
  }
  return 0
}

function makePlaceholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ')
}

/**
 * Adapts a `pg`-style client (`$1, $2, ...` positional parameters) to the
 * `?`-placeholder `CredentialHistorySqlExecutor` contract used by MikroORM's
 * `Migration.execute`.
 *
 * @internal
 */
export function createPgCredentialHistoryExecutor(client: PgLikeQueryClient): CredentialHistorySqlExecutor {
  return async (sql: string, params: readonly unknown[] = []) => {
    let index = 0
    const pgSql = sql.replace(/\?/g, () => {
      index += 1
      return `$${index}`
    })
    return client.query(pgSql, params)
  }
}

/**
 * Clears `command_payload` and `undo_token` and sets `stripped_at = now()` in
 * keyset-paginated batches for rows in the closed credential-bearing
 * `resource_kind` list.
 *
 * Preserves `snapshot_before`, `snapshot_after`, `changes_json`, and
 * `context_json`. Requires no tenant encryption key and resumes safely after
 * interruption because already-stripped rows (`stripped_at IS NOT NULL`) are
 * never re-selected or re-updated.
 *
 * @internal
 */
export async function stripCredentialHistory(
  execute: CredentialHistorySqlExecutor,
  options: StripCredentialHistoryOptions = {},
): Promise<StripCredentialHistoryResult> {
  const batchSize = normalizeBatchSize(options.batchSize)
  const kinds = [...CREDENTIAL_HISTORY_RESOURCE_KINDS]
  const kindPlaceholders = makePlaceholders(kinds.length)

  let tenants: Array<string | null>
  if (options.tenantId !== undefined) {
    tenants = [options.tenantId]
  } else {
    const tenantRows = extractRows(
      await execute(
        `select distinct "tenant_id"
         from "action_logs"
         where "resource_kind" in (${kindPlaceholders})
           and "stripped_at" is null
         order by "tenant_id" asc nulls first`,
        kinds,
      ),
    )
    const seen = new Set<string | null>()
    tenants = []
    for (const row of tenantRows) {
      const value = row.tenant_id === null || row.tenant_id === undefined ? null : String(row.tenant_id)
      if (!seen.has(value)) {
        seen.add(value)
        tenants.push(value)
      }
    }
  }

  let batches = 0
  let stripped = 0

  for (const tenantId of tenants) {
    let lastId: string | null = null

    for (;;) {
      const selectParams: unknown[] = []
      const tenantPredicate = tenantId === null
        ? '"tenant_id" is null'
        : '"tenant_id" = ?'
      if (tenantId !== null) selectParams.push(tenantId)
      selectParams.push(...kinds)

      const cursorPredicate = lastId !== null ? '\n           and "id" > ?' : ''
      if (lastId !== null) selectParams.push(lastId)
      selectParams.push(batchSize)

      const batchRows = extractRows(
        await execute(
          `select "id"
           from "action_logs"
           where ${tenantPredicate}
             and "resource_kind" in (${kindPlaceholders})
             and "stripped_at" is null${cursorPredicate}
           order by "id" asc
           limit ?`,
          selectParams,
        ),
      )

      const ids = batchRows
        .map((row) => (typeof row.id === 'string' ? row.id : row.id != null ? String(row.id) : ''))
        .filter((id) => id.length > 0)

      if (ids.length === 0) break

      const idPlaceholders = makePlaceholders(ids.length)
      const updateResult = await execute(
        `update "action_logs"
         set "command_payload" = null,
             "undo_token" = null,
             "stripped_at" = now()
         where "id" in (${idPlaceholders})
           and "stripped_at" is null
         returning "id"`,
        ids,
      )

      batches += 1
      stripped += extractAffectedCount(updateResult)
      lastId = ids[ids.length - 1]

      if (ids.length < batchSize) break
    }
  }

  return {
    tenantsProcessed: tenants.length,
    batches,
    stripped,
  }
}

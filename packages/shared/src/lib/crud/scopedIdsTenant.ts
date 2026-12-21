import { isCrudHttpError } from './errors'

export type ResolveTenantFromScopedIdsOptions<TRecord> = {
  /** Caller-supplied record identifiers (e.g. from `?ids=`). */
  ids: readonly string[]
  /** Whether the caller is a super-admin allowed to discover tenant scope directly from `ids`. */
  isSuperAdmin: boolean
  /**
   * Resolves the caller's permitted record identifiers for scope intersection.
   * Not called for super-admins. Any rejection or empty/null result fails closed
   * without running `findRecords`.
   */
  resolveAllowedIds: () => Promise<readonly string[] | null | undefined>
  /** Loads records matching the already-scoped identifiers to derive candidate tenant IDs. */
  findRecords: (scopedIds: string[]) => Promise<readonly TRecord[]>
  /** Extracts the owning tenant identifier from a discovered record. */
  extractTenantId: (record: TRecord) => string | null | undefined
  /** Re-validates a single derived tenant identifier against the central tenant guard. */
  enforceTenantSelection: (tenantId: string) => Promise<string | null>
}

export type ResolveTenantFromScopedIdsResult =
  | { status: 'resolved'; tenantId: string }
  | { status: 'none' }
  | { status: 'ambiguous' }
  | { status: 'denied'; httpStatus: number; body: Record<string, unknown> }

function normalizeNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeIdList(ids: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of ids) {
    const normalized = normalizeNonEmptyString(raw)
    if (!normalized) continue
    const key = normalized.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(key)
  }
  return result
}

/**
 * Safely derives a single operating tenant ID from caller-supplied `?ids=` values
 * when no tenant is already bound to the request.
 *
 * - Non-super-admins: intersects supplied IDs (case-insensitively) with the caller's
 *   permitted scope from `resolveAllowedIds()` before any discovery query runs. A null,
 *   empty, or failing scope lookup fails closed (`{ status: 'none' }`) without calling
 *   `findRecords`.
 * - Super-admins: skips scope intersection so cross-tenant discovery remains available.
 * - Single candidate tenant: re-validates through `enforceTenantSelection()`. Any
 *   `CrudHttpError` is returned as `{ status: 'denied', httpStatus, body }`.
 * - Multiple candidate tenants: returns `{ status: 'ambiguous' }`.
 */
export async function resolveTenantFromScopedIds<TRecord>(
  options: ResolveTenantFromScopedIdsOptions<TRecord>,
): Promise<ResolveTenantFromScopedIdsResult> {
  const requestedIds = normalizeIdList(options.ids)
  if (requestedIds.length === 0) {
    return { status: 'none' }
  }

  let scopedIds = requestedIds
  if (!options.isSuperAdmin) {
    let allowedIds: readonly string[] | null | undefined = null
    try {
      allowedIds = await options.resolveAllowedIds()
    } catch {
      allowedIds = null
    }
    if (!Array.isArray(allowedIds) || allowedIds.length === 0) {
      return { status: 'none' }
    }
    const allowedSet = new Set(normalizeIdList(allowedIds))
    scopedIds = requestedIds.filter((id) => allowedSet.has(id))
    if (scopedIds.length === 0) {
      return { status: 'none' }
    }
  }

  const records = await options.findRecords(scopedIds)
  const tenantCandidates = new Map<string, string>()
  for (const record of records) {
    const candidate = normalizeNonEmptyString(options.extractTenantId(record))
    if (!candidate) continue
    const key = candidate.toLowerCase()
    if (!tenantCandidates.has(key)) tenantCandidates.set(key, candidate)
  }

  if (tenantCandidates.size === 0) {
    return { status: 'none' }
  }
  if (tenantCandidates.size > 1) {
    return { status: 'ambiguous' }
  }

  const candidateTenantId = Array.from(tenantCandidates.values())[0]!
  try {
    const enforced = normalizeNonEmptyString(await options.enforceTenantSelection(candidateTenantId))
    return enforced ? { status: 'resolved', tenantId: enforced } : { status: 'none' }
  } catch (error) {
    if (isCrudHttpError(error)) {
      const body: Record<string, unknown> = error.body && typeof error.body === 'object' ? error.body : { error: error.message }
      return { status: 'denied', httpStatus: error.status, body }
    }
    throw error
  }
}

/**
 * Tenant Health aggregate for the Phase 0 microbenchmark only (poc/apm-phase0
 * branch). Report §9.3: `O(T)` series keyed by tenant id with a 500–1000
 * tenant cap folded into `__other__`; no endpoint or SQL dimension.
 */
import { createDistribution, recordDistribution, type Distribution } from './apm-stub'

export const TENANT_OVERFLOW_KEY = '__other__'
const TENANT_ENTRY_BYTES = 48 + 2 * 256 + 64

export type TenantHealthSeries = {
  latencyMs: Distribution
  dbMs: Distribution
  requests: number
  serverErrors: number
  conflicts: number
  queries: number
}

export type TenantHealthAggregate = {
  record(tenantId: string | null, latencyMs: number, dbMs: number, status: number, queries: number): void
  size(): number
  overflowHits(): number
  approxBytes(): number
  reset(): void
}

function createSeries(): TenantHealthSeries {
  return { latencyMs: createDistribution(), dbMs: createDistribution(), requests: 0, serverErrors: 0, conflicts: 0, queries: 0 }
}

export function createTenantHealthAggregate(maxTenants: number): TenantHealthAggregate {
  let entries = new Map<string, TenantHealthSeries>()
  let overflow = 0
  let keyBytes = 0
  const resolve = (tenantId: string): TenantHealthSeries => {
    const existing = entries.get(tenantId)
    if (existing) return existing
    if (entries.size < maxTenants) {
      const created = createSeries()
      entries.set(tenantId, created)
      keyBytes += tenantId.length * 2
      return created
    }
    overflow += 1
    let other = entries.get(TENANT_OVERFLOW_KEY)
    if (!other) {
      other = createSeries()
      entries.set(TENANT_OVERFLOW_KEY, other)
    }
    return other
  }
  return {
    record(tenantId, latencyMs, dbMs, status, queries) {
      if (!tenantId) return
      const series = resolve(tenantId)
      series.requests += 1
      series.queries += queries
      if (status >= 500) series.serverErrors += 1
      if (status === 409) series.conflicts += 1
      recordDistribution(series.latencyMs, latencyMs)
      recordDistribution(series.dbMs, dbMs)
    },
    size: () => entries.size,
    overflowHits: () => overflow,
    approxBytes: () => keyBytes + entries.size * TENANT_ENTRY_BYTES,
    reset() {
      entries = new Map()
      overflow = 0
      keyBytes = 0
    },
  }
}

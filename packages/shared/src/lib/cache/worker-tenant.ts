import { getCurrentCacheTenant, runWithCacheTenant } from '@open-mercato/cache'
import type { DatabaseExecutionContext } from '../db/runtime'

export { getCurrentCacheTenant, runWithCacheTenant }

// Matches TENANT_KEY in packages/cache/src/record-sealing.ts (lowercase UUID).
const CACHE_TENANT_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export type WorkerCacheTenantInput = Readonly<{
  databaseContext?: DatabaseExecutionContext | null
  metadata?: Readonly<Record<string, unknown>> | null
  payload?: unknown
}>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readOwnTenantId(source: unknown): { present: true; value: unknown } | { present: false } {
  if (!isRecord(source)) return { present: false }
  if (!Object.prototype.hasOwnProperty.call(source, 'tenantId')) return { present: false }
  const value = source.tenantId
  if (value === undefined) return { present: false }
  return { present: true, value }
}

/**
 * Normalizes a tenant identifier for cache scoping and record sealing.
 * Returns a lowercase UUID string, or `null` when absent or invalid.
 */
export function normalizeCacheTenantId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return CACHE_TENANT_UUID_PATTERN.test(normalized) ? normalized : null
}

/**
 * Resolves a trusted tenant UUID for binding `runWithCacheTenant(...)` inside
 * background worker entrypoints.
 *
 * Security invariants:
 * - Never reads `metadata._tenant` (observability-only and forgeable).
 * - When a validated `DatabaseExecutionContext` is supplied, trusts it
 *   exclusively (`kind === 'tenant'` -> lowercase UUID, anything else -> `null`).
 * - Otherwise reads only trusted fields (`metadata.tenantId`, `payload.tenantId`,
 *   `payload.scope.tenantId`, and for event envelopes `payload.options.tenantId`)
 *   and fails closed to `null` if any present field is invalid or if fields disagree.
 */
export function resolveWorkerCacheTenantId(input: WorkerCacheTenantInput): string | null {
  if (input.databaseContext != null) {
    return input.databaseContext.kind === 'tenant'
      ? normalizeCacheTenantId(input.databaseContext.tenantId)
      : null
  }

  const candidates: unknown[] = []

  const metadataTenant = readOwnTenantId(input.metadata)
  if (metadataTenant.present) {
    candidates.push(metadataTenant.value)
  }

  if (isRecord(input.payload)) {
    const payloadTenant = readOwnTenantId(input.payload)
    if (payloadTenant.present) {
      candidates.push(payloadTenant.value)
    }

    const scopeTenant = readOwnTenantId(input.payload.scope)
    if (scopeTenant.present) {
      candidates.push(scopeTenant.value)
    }

    if (typeof input.payload.event === 'string' && input.payload.event.trim().length > 0) {
      const eventOptionsTenant = readOwnTenantId(input.payload.options)
      if (eventOptionsTenant.present) {
        candidates.push(eventOptionsTenant.value)
      }
    }
  }

  if (candidates.length === 0) {
    return null
  }

  let resolved: string | null = null
  for (const candidate of candidates) {
    const normalized = normalizeCacheTenantId(candidate)
    if (!normalized) return null
    if (resolved !== null && resolved !== normalized) return null
    resolved = normalized
  }

  return resolved
}

/**
 * Runs `fn` with the normalized cache tenant (`null` when invalid or absent),
 * explicitly clearing any outer AsyncLocalStorage cache tenant scope.
 */
export function runWithNormalizedCacheTenant<T>(tenantId: unknown, fn: () => T): T
export function runWithNormalizedCacheTenant<T>(tenantId: unknown, fn: () => Promise<T>): Promise<T>
export function runWithNormalizedCacheTenant<T>(tenantId: unknown, fn: () => T | Promise<T>): T | Promise<T> {
  return runWithCacheTenant(normalizeCacheTenantId(tenantId), fn)
}

/**
 * Resolves the trusted cache tenant from worker job inputs and executes `fn`
 * inside `runWithCacheTenant(...)`. For system/global/untrusted jobs, explicitly
 * calls `runWithCacheTenant(null, fn)` so no outer tenant scope can leak.
 */
export function runWithWorkerCacheTenant<T>(input: WorkerCacheTenantInput, fn: () => T): T
export function runWithWorkerCacheTenant<T>(input: WorkerCacheTenantInput, fn: () => Promise<T>): Promise<T>
export function runWithWorkerCacheTenant<T>(input: WorkerCacheTenantInput, fn: () => T | Promise<T>): T | Promise<T> {
  return runWithCacheTenant(resolveWorkerCacheTenantId(input), fn)
}

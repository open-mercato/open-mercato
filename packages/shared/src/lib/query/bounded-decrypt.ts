import type { DecryptScopeDecision } from '../encryption/decryptScope'
import type { TenantFieldDecryptor } from '../encryption/tenantDataEncryptionService'

/**
 * Maps `items` through `mapper` with at most `concurrency` calls in flight at
 * once, preserving input order in the output. Chunks are processed
 * sequentially; within a chunk, calls run in parallel via `Promise.all`.
 *
 * When `concurrency` is non-positive or `>= items.length`, this is
 * equivalent to a plain `Promise.all(items.map(mapper))`.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (concurrency <= 0 || items.length <= concurrency) {
    return Promise.all(items.map((item, index) => mapper(item, index)))
  }
  const results: R[] = new Array(items.length)
  for (let start = 0; start < items.length; start += concurrency) {
    const chunk = items.slice(start, start + concurrency)
    const chunkResults = await Promise.all(
      chunk.map((item, offset) => mapper(item, start + offset)),
    )
    for (let i = 0; i < chunkResults.length; i++) results[start + i] = chunkResults[i]
  }
  return results
}

const YIELD_EVERY_ROWS = 2_000

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve))

/**
 * {@link mapWithConcurrency} for large row sets: gives the event loop a turn every `yieldEvery`
 * items. A per-row decrypt that finds its key in a cache only awaits microtasks, so without this
 * a long scan blocks every other request until the last row.
 */
export async function mapWithConcurrencyYielding<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
  yieldEvery: number = YIELD_EVERY_ROWS,
): Promise<R[]> {
  const results: R[] = []
  for (let start = 0; start < items.length; start += yieldEvery) {
    if (start > 0) await yieldToEventLoop()
    const batch = await mapWithConcurrency(
      items.slice(start, start + yieldEvery),
      concurrency,
      (item, offset) => mapper(item, start + offset),
    )
    for (const result of batch) results.push(result)
  }
  return results
}

export type LeanSortCandidateDecryptOptions<T extends Record<string, unknown>> = {
  resolveScope: (row: T) => DecryptScopeDecision
  createDecryptor: (tenantId: string | null, organizationId: string | null) => Promise<TenantFieldDecryptor>
  slowDecrypt: (row: T) => Promise<T>
  isFatal: (err: unknown) => boolean
  onError: (err: unknown) => void
  concurrency: number
  yieldEvery?: number
}

type ScopeDecryptor = {
  tenantId: string | null
  organizationId: string | null
  decryptor: TenantFieldDecryptor | null
}

/**
 * Decrypts phase-1 sort candidates with one decryptor per (tenant, organization) scope and a
 * synchronous per-row loop. Every pass yields to the event loop every `yieldEvery` rows. A row the
 * current key does not open is completed by the decryptor's own `finish()`; rows of a scope whose
 * decryptor failed to build go through `slowDecrypt`, the per-row path, so results match it row
 * for row.
 */
export async function decryptSortCandidatesLean<T extends Record<string, unknown>>(
  rows: readonly T[],
  options: LeanSortCandidateDecryptOptions<T>,
): Promise<T[]> {
  const yieldEvery = options.yieldEvery ?? YIELD_EVERY_ROWS
  const rowScopes: Array<ScopeDecryptor | null> = new Array(rows.length)
  const scopes = new Map<string | null, Map<string | null, ScopeDecryptor>>()
  let previous: ScopeDecryptor | null = null
  for (let index = 0; index < rows.length; index += 1) {
    if (index > 0 && index % yieldEvery === 0) await yieldToEventLoop()
    const decision = options.resolveScope(rows[index])
    if (!decision.decrypt) {
      rowScopes[index] = null
      continue
    }
    const { tenantId, organizationId } = decision
    if (!previous || previous.tenantId !== tenantId || previous.organizationId !== organizationId) {
      const tenantScopes: Map<string | null, ScopeDecryptor> = scopes.get(tenantId) ?? new Map()
      scopes.set(tenantId, tenantScopes)
      previous = tenantScopes.get(organizationId) ?? { tenantId, organizationId, decryptor: null }
      tenantScopes.set(organizationId, previous)
    }
    rowScopes[index] = previous
  }
  const distinctScopes = Array.from(scopes.values()).flatMap((tenantScopes) => Array.from(tenantScopes.values()))
  await mapWithConcurrency(distinctScopes, options.concurrency, async (scope) => {
    try {
      scope.decryptor = await options.createDecryptor(scope.tenantId, scope.organizationId)
    } catch (err) {
      if (options.isFatal(err)) throw err
      options.onError(err)
    }
  })
  const results: T[] = new Array(rows.length)
  const slowIndexes: number[] = []
  const pending: Array<{ index: number; finish: () => Promise<Record<string, unknown>> }> = []
  for (let index = 0; index < rows.length; index += 1) {
    if (index > 0 && index % yieldEvery === 0) await yieldToEventLoop()
    const row = rows[index]
    const scope = rowScopes[index]
    if (!scope) {
      results[index] = row
      continue
    }
    if (!scope.decryptor) {
      slowIndexes.push(index)
      continue
    }
    try {
      const outcome = scope.decryptor.decrypt(row)
      if (outcome.needsSlowPath) pending.push({ index, finish: outcome.finish })
      else results[index] = { ...row, ...outcome.payload } as T
    } catch (err) {
      if (options.isFatal(err)) throw err
      options.onError(err)
      results[index] = row
    }
  }
  await mapWithConcurrencyYielding(pending, options.concurrency, async ({ index, finish }) => {
    try {
      results[index] = { ...rows[index], ...(await finish()) } as T
    } catch (err) {
      if (options.isFatal(err)) throw err
      options.onError(err)
      results[index] = rows[index]
    }
  }, yieldEvery)
  await mapWithConcurrencyYielding(slowIndexes, options.concurrency, async (index) => {
    results[index] = await options.slowDecrypt(rows[index])
  }, yieldEvery)
  return results
}

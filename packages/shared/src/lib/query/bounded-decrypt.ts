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

export type SortCandidateScope =
  | { decrypt: true; tenantId: string | null; organizationId: string | null }
  | { decrypt: false }

export type SortCandidateDecryptOutcome =
  | { payload: Record<string, unknown>; needsSlowPath: false }
  | { payload: Record<string, unknown>; needsSlowPath: true; finish?: () => Promise<Record<string, unknown>> }

export type SortCandidateDecryptor = {
  decrypt: (payload: Record<string, unknown>) => SortCandidateDecryptOutcome
}

export type LeanSortCandidateDecryptOptions<T extends Record<string, unknown>> = {
  resolveScope: (row: T) => SortCandidateScope
  createDecryptor: (tenantId: string | null, organizationId: string | null) => Promise<SortCandidateDecryptor>
  slowDecrypt: (row: T) => Promise<T>
  isFatal: (err: unknown) => boolean
  onError: (err: unknown) => void
  concurrency: number
  yieldEvery?: number
}

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve))

const buildScopeKey = (scope: SortCandidateScope): string =>
  (scope.decrypt ? `${scope.tenantId ?? '\0'}\u0001${scope.organizationId ?? '\0'}` : '')

/**
 * Decrypts phase-1 sort candidates with one decryptor per (tenant, organization) scope and a
 * synchronous per-row loop that yields to the event loop every `yieldEvery` rows. A row the current
 * key does not open is completed by the decryptor's own `finish()`; rows of a scope whose decryptor
 * failed to build, or an outcome without `finish`, go through `slowDecrypt`, the per-row path, so
 * results match it row for row.
 */
export async function decryptSortCandidatesLean<T extends Record<string, unknown>>(
  rows: readonly T[],
  options: LeanSortCandidateDecryptOptions<T>,
): Promise<T[]> {
  const yieldEvery = options.yieldEvery ?? 2_000
  const scopes = rows.map((row) => options.resolveScope(row))
  const decryptors = new Map<string, SortCandidateDecryptor | null>()
  for (const scope of scopes) {
    if (!scope.decrypt) continue
    const key = buildScopeKey(scope)
    if (decryptors.has(key)) continue
    try {
      decryptors.set(key, await options.createDecryptor(scope.tenantId, scope.organizationId))
    } catch (err) {
      if (options.isFatal(err)) throw err
      options.onError(err)
      decryptors.set(key, null)
    }
  }
  const results: T[] = new Array(rows.length)
  const slowIndexes: number[] = []
  const pending: Array<{ index: number; finish: () => Promise<Record<string, unknown>> }> = []
  for (let index = 0; index < rows.length; index += 1) {
    if (yieldEvery > 0 && index > 0 && index % yieldEvery === 0) await yieldToEventLoop()
    const row = rows[index]
    const scope = scopes[index]
    if (!scope.decrypt) {
      results[index] = row
      continue
    }
    const decryptor = decryptors.get(buildScopeKey(scope))
    if (!decryptor) {
      slowIndexes.push(index)
      continue
    }
    try {
      const outcome = decryptor.decrypt(row)
      if (!outcome.needsSlowPath) results[index] = { ...row, ...outcome.payload } as T
      else if (outcome.finish) pending.push({ index, finish: outcome.finish })
      else slowIndexes.push(index)
    } catch (err) {
      if (options.isFatal(err)) throw err
      options.onError(err)
      results[index] = row
    }
  }
  if (pending.length) {
    const finished = await mapWithConcurrency(pending, options.concurrency, async ({ index, finish }) => {
      try {
        return { ...rows[index], ...(await finish()) } as T
      } catch (err) {
        if (options.isFatal(err)) throw err
        options.onError(err)
        return rows[index]
      }
    })
    pending.forEach(({ index }, position) => { results[index] = finished[position] })
  }
  if (slowIndexes.length) {
    const slowRows = await mapWithConcurrency(slowIndexes, options.concurrency, (index) => options.slowDecrypt(rows[index]))
    slowIndexes.forEach((rowIndex, position) => { results[rowIndex] = slowRows[position] })
  }
  return results
}

import type { Kysely } from 'kysely'

type CoverageReadHint = { executor: Kysely<any>; ttlMs: number }

// The in-process event bus delivers the original payload object. Use its
// identity so the public payload stays unchanged and write-triggered recounts
// still perform their own refresh after the mutation commits.
const readHints = new WeakMap<object, CoverageReadHint>()

export function markCoverageReadHint(payload: object, hint: CoverageReadHint): () => void {
  readHints.set(payload, hint)
  return () => { readHints.delete(payload) }
}

export function takeCoverageReadHint(payload: object): CoverageReadHint | undefined {
  const hint = readHints.get(payload)
  readHints.delete(payload)
  return hint
}

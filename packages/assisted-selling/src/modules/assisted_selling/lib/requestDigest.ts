import { createHash } from 'node:crypto'

/**
 * Canonical JSON (sorted keys, `undefined` as `null`), the same rule as cart's request digest,
 * which is module-private to `cart` and therefore mirrored here (spec §6.3, S23).
 */
function canonicalize(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export function computeAssistedSellingRequestDigest(body: unknown): string {
  return createHash('sha256').update(canonicalize(body)).digest('hex')
}

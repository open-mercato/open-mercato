/**
 * Recursively canonicalizes a JSON-ish value so that two structurally-equal
 * inputs serialize identically regardless of object key order. Arrays keep their
 * order (order is semantically meaningful); object keys are sorted; primitives
 * pass through. Non-finite numbers / undefined collapse to null (matching
 * JSON.stringify semantics) so the result is always a stable string.
 *
 * Import-free so browser code can share it; content hashes depend on the output.
 */
function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(canonicalize)
  const record = value as Record<string, unknown>
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const canonicalChild = canonicalize(record[key])
    if (canonicalChild !== undefined) sorted[key] = canonicalChild
  }
  return sorted
}

export function canonicalJson(input: unknown): string {
  return JSON.stringify(canonicalize(input) ?? null)
}

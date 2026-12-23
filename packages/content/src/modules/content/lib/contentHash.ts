import { createHash } from 'node:crypto'
import type { LegalDocumentLocalesMap } from '../data/entities'

function sortKeysDeep(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(sortKeysDeep)
  const record = value as Record<string, unknown>
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(record).sort((left, right) => left < right ? -1 : left > right ? 1 : 0)) {
    const entry = record[key]
    if (entry !== undefined) {
      sorted[key] = sortKeysDeep(entry)
    }
  }
  return sorted
}

export function canonicalizeJson(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value))
}

export function computeLegalDocumentContentHash(input: {
  kind: string
  version: number
  locales: LegalDocumentLocalesMap
}): string {
  const payload = canonicalizeJson({
    kind: input.kind,
    version: input.version,
    locales: input.locales,
  })
  const digest = createHash('sha256').update(payload, 'utf8').digest('hex')
  return `sha256:${digest}`
}

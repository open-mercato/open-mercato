import type { Dataset, FilterExpr } from '@open-mercato/shared/modules/reports/dsl'
import { isEncryptedLikeField } from '@open-mercato/shared/lib/query/engine'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { resolveSearchConfig, type SearchConfig } from '@open-mercato/shared/lib/search/config'
import { tokenizeText } from '@open-mercato/shared/lib/search/tokenize'
import { readEncryptedFieldSet, type AggregateDeps } from './sql/aggregate'
import { FieldNotAggregatableError } from './sql/errors'

const EQUALITY_OPS = new Set(['eq', 'ne', 'in', 'nin'])
const RANGE_OPS = new Set(['gt', 'gte', 'lt', 'lte', 'between'])
const TEXT_MATCH_OPS = new Set(['contains', 'starts_with', 'ends_with'])

function literalLeaves(filters: readonly FilterExpr[], into: Array<Extract<FilterExpr, { kind: 'literal' }>> = []) {
  for (const filter of filters) {
    if (filter.kind === 'group') literalLeaves(filter.children, into)
    else if (filter.kind === 'literal') into.push(filter)
  }
  return into
}

function isNullValue(value: unknown): boolean {
  return value === null || value === undefined
}

/** Whether a text-match term yields search tokens; encrypted columns are only searchable through them. */
export function textMatchHasTokens(value: unknown, config: SearchConfig = resolveSearchConfig()): boolean {
  if (!config.enabled) return false
  const term = String(value ?? '').replace(/[%_]/g, ' ').trim()
  if (!term) return false
  return tokenizeText(term, config).hashes.length > 0
}

/**
 * QueryEngine flat lists hold filters on encrypted base columns to the same
 * rules as the SQL engine (`assertNoEncryptedUse` / `resolveEncryptedTextMatch`
 * in `sql/aggregate.ts`), instead of silently returning wrong rows:
 * - equality (`eq` / `ne` / `in` / `nin` with a value) and ranges compare
 *   randomized ciphertext and never match: refused;
 * - text matches run on search tokens, and a term too short to tokenize (or
 *   search switched off) drops the predicate in the engine, so every row came
 *   back: refused.
 * Null checks stay allowed. Throws `FieldNotAggregatableError` (400
 * `field_not_aggregatable`). Encrypted means declared `encrypted: true` or in
 * the tenant encryption map (an unreadable map falls back to the declaration).
 */
export async function assertEncryptedFiltersSupported(input: {
  dataset: Pick<Dataset, 'fields' | 'entityType'>
  tenantId: string
  filters: readonly FilterExpr[]
  container?: AggregateDeps['container']
  searchConfig?: SearchConfig
}): Promise<void> {
  const leaves = literalLeaves(input.filters).filter((leaf) => {
    if (leaf.field.includes('.') || leaf.field.startsWith('cf:')) return false
    if (EQUALITY_OPS.has(leaf.op)) return !isNullValue(leaf.value)
    return RANGE_OPS.has(leaf.op) || TEXT_MATCH_OPS.has(leaf.op)
  })
  if (!leaves.length) return
  const declared = new Map(input.dataset.fields.map((field) => [field.key, field]))
  let encrypted: ReadonlySet<string> | null = new Set()
  if (isTenantDataEncryptionEnabled() && input.container) {
    encrypted = await readEncryptedFieldSet(input.container, input.dataset.entityType, input.tenantId)
  }
  const isEncrypted = (field: string) => declared.get(field)?.encrypted === true || (encrypted ? isEncryptedLikeField(encrypted, field) : false)
  const byValue = new Set<string>()
  const untokenized = new Set<string>()
  const config = input.searchConfig ?? resolveSearchConfig()
  for (const leaf of leaves) {
    if (!isEncrypted(leaf.field)) continue
    if (TEXT_MATCH_OPS.has(leaf.op)) {
      if (!textMatchHasTokens(leaf.value, config)) untokenized.add(leaf.field)
      continue
    }
    byValue.add(leaf.field)
  }
  if (byValue.size) {
    throw new FieldNotAggregatableError(Array.from(byValue), 'encrypted fields cannot be grouped, aggregated or filtered by value')
  }
  if (untokenized.size) {
    throw new FieldNotAggregatableError(Array.from(untokenized), 'encrypted text match unavailable (no-tokens): use a longer search term')
  }
}

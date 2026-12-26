import type { ConfigurationDefinitionInput } from '../../data/validators'
import { REFERENCE_PARTS, buildReferenceDefinition, type ReferencePart } from '../../lib/referenceModel'

/** A reference part with the SKU and title of the catalog product the test creates for it. */
export type StudioReferencePart = ReferencePart & { fixtureSku: string; fixtureTitle: string }

export function studioReferenceParts(suffix: string): StudioReferencePart[] {
  return REFERENCE_PARTS.map((part) => ({
    ...part,
    fixtureSku: `QA-PCFG-010-${part.sku}-${suffix}`,
    fixtureTitle: `QA PCFG 010 ${part.title} ${suffix}`,
  }))
}

/**
 * The whole reference telehandler of `lib/referenceModel.ts`, with the test's own SKUs, which TC-PCFG-010 builds
 * through the studio forms.
 */
export function buildStudioReferenceDefinition(input: {
  priceKindId: string
  currencyCode: string
  parts: readonly StudioReferencePart[]
}): ConfigurationDefinitionInput {
  const definition = buildReferenceDefinition({ currencyCode: input.currencyCode, priceKindId: input.priceKindId })
  const fixtureSku = new Map(input.parts.map((part) => [part.sku, part.fixtureSku]))
  return {
    ...definition,
    lookups: definition.lookups.map((lookup) =>
      lookup.kind === 'value'
        ? { ...lookup, rows: lookup.rows.map((row) => (typeof row.value === 'string' ? { ...row, value: fixtureSku.get(row.value) ?? row.value } : row)) }
        : lookup,
    ),
    bom: definition.bom.map((line) => ({
      ...line,
      ...(line.sku ? { sku: fixtureSku.get(line.sku) ?? line.sku } : {}),
    })),
  }
}

type Canonical = null | boolean | number | string | Canonical[] | { [key: string]: Canonical }

export function canonicalize(value: unknown): Canonical {
  if (value === null || value === undefined) return null
  if (Array.isArray(value)) return value.map((entry) => canonicalize(entry))
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const result: { [key: string]: Canonical } = {}
    for (const key of Object.keys(record).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))) {
      if (record[key] !== undefined) result[key] = canonicalize(record[key])
    }
    return result
  }
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') return value
  return null
}

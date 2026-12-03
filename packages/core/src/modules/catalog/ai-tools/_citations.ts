import {
  emitCitations,
  toRecordCitation,
  type AiCitationCandidate,
  type AiCitationCandidateCollector,
} from '@open-mercato/shared/lib/ai/citations'
import type { AiToolUiPartCollector } from '@open-mercato/shared/lib/ai/tool-types'
import {
  CATALOG_OFFER_ENTITY_ID,
  CATALOG_PRODUCT_CATEGORY_ENTITY_ID,
  CATALOG_PRODUCT_ENTITY_ID,
  CATALOG_PRODUCT_VARIANT_ENTITY_ID,
  buildCategoryCitationLabel,
  buildCategoryHref,
  buildOfferCitationLabel,
  buildOfferHref,
  buildProductCitationLabel,
  buildProductHref,
  buildVariantCitationLabel,
  buildVariantHref,
} from '../lib/recordLinks'

export const CITATIONS_TOOL_TAG = 'citations'

type CitationContext = {
  citationCandidates?: AiCitationCandidateCollector
  uiParts?: AiToolUiPartCollector
}

type CitableRow = Record<string, unknown>

function readId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function toProductCitation(row: CitableRow): AiCitationCandidate | null {
  const id = readId(row.id)
  if (!id) return null
  return toRecordCitation({
    entityId: CATALOG_PRODUCT_ENTITY_ID,
    recordId: id,
    label: buildProductCitationLabel(row),
    href: buildProductHref(id),
  })
}

export function toVariantCitation(row: CitableRow, fallbackProductId?: string | null): AiCitationCandidate | null {
  const id = readId(row.id)
  if (!id) return null
  const productId = readId(row.productId) ?? readId(row.product_id) ?? fallbackProductId ?? null
  return toRecordCitation({
    entityId: CATALOG_PRODUCT_VARIANT_ENTITY_ID,
    recordId: id,
    label: buildVariantCitationLabel(row),
    href: buildVariantHref(productId, id),
  })
}

export function toCategoryCitation(row: CitableRow): AiCitationCandidate | null {
  const id = readId(row.id)
  if (!id) return null
  return toRecordCitation({
    entityId: CATALOG_PRODUCT_CATEGORY_ENTITY_ID,
    recordId: id,
    label: buildCategoryCitationLabel(row),
    href: buildCategoryHref(id),
  })
}

export function toOfferCitation(row: CitableRow): AiCitationCandidate | null {
  const id = readId(row.id)
  if (!id) return null
  const productId = readId(row.productId) ?? readId(row.product_id)
  return toRecordCitation({
    entityId: CATALOG_OFFER_ENTITY_ID,
    recordId: id,
    label: buildOfferCitationLabel(row),
    href: buildOfferHref(productId),
  })
}

export function emitCatalogCitations(
  ctx: CitationContext | null | undefined,
  candidates: ReadonlyArray<AiCitationCandidate | null>,
): void {
  const accepted = candidates.filter((candidate): candidate is AiCitationCandidate => candidate !== null)
  if (accepted.length === 0) return
  emitCitations(ctx, accepted, { candidatesOnly: true })
}

export function withCitationsTag<T extends { tags?: string[] }>(definition: T): T {
  const tags = definition.tags ?? []
  if (!tags.includes(CITATIONS_TOOL_TAG)) definition.tags = [...tags, CITATIONS_TOOL_TAG]
  return definition
}

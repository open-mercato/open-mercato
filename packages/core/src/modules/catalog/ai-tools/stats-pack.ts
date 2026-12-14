/**
 * `catalog.show_stats` — example dynamic UI-part tool.
 *
 * Demonstrates the generic UI-part contract: any tool can return a JSON
 * envelope `{ uiPart: { componentId, payload } }` (or a `uiParts: [...]`
 * array) and the chat client surfaces it inline. The catalog stats card
 * is the canonical dynamic example; module authors copy this file +
 * `components/CatalogStatsCard.tsx` to ship their own cards.
 *
 * Read-only — no `prepareMutation` gate, no DB writes.
 */

import { z } from 'zod'
import { resolveAiToolScope } from '@open-mercato/core/modules/directory/utils/aiToolScope'
import { CatalogProduct, CatalogProductCategory, CatalogProductTag } from '../data/entities'
import type { CatalogAiToolDefinition } from './types'
import { resolveEm } from './_shared'
import { resolveAiToolRecordReadGuard } from '@open-mercato/shared/lib/access/aiTool'
import type { RecordReadGuard } from '@open-mercato/shared/lib/access/route'
import type { EntityManager } from '@mikro-orm/postgresql'
import { E } from '#generated/entities.ids.generated'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'

const showStatsInput = z
  .object({
    note: z
      .string()
      .max(160)
      .optional()
      .describe(
        'Optional one-line note to render below the stats grid (e.g. "as of today" or a quick observation).',
      ),
  })
  .passthrough()

const STATS_REQUIRED_FEATURES = ['catalog.products.view']

const READABLE_PRODUCT_BATCH_SIZE = 1000

async function countReadableProducts(
  em: EntityManager,
  recordAccess: RecordReadGuard,
  where: Record<string, unknown>,
): Promise<number> {
  const accessScope = await recordAccess.ormScope(E.catalog.catalog_product, em, CatalogProduct)
  if (accessScope.kind === 'deny') return 0
  if (accessScope.kind === 'filter') return em.count(CatalogProduct, { $and: [where, accessScope.filter] })
  if (accessScope.kind === 'unrestricted') return em.count(CatalogProduct, where)
  let readableCount = 0
  let lastId: string | null = null
  for (;;) {
    const batchWhere: Record<string, unknown> = lastId ? { $and: [where, { id: { $gt: lastId } }] } : where
    const rows: CatalogProduct[] = await findWithDecryption(
      em,
      CatalogProduct,
      batchWhere,
      { fields: ['id'], orderBy: { id: 'asc' }, limit: READABLE_PRODUCT_BATCH_SIZE },
    )
    if (rows.length === 0) break
    const readable = await recordAccess.filterIds(E.catalog.catalog_product, rows.map((row) => row.id))
    readableCount += readable.length
    if (rows.length < READABLE_PRODUCT_BATCH_SIZE) break
    lastId = rows[rows.length - 1].id
  }
  return readableCount
}

const showStatsTool: CatalogAiToolDefinition = {
  name: 'catalog.show_stats',
  displayName: 'Show catalog stats',
  description:
    'Displays a compact "Catalog overview" card in the chat with live counts: total products, active products, categories, and tags for the current tenant. Use this when the operator asks for a high-level snapshot of the catalog (e.g. "give me catalog stats", "how many products do we have", "show overview"). Returns a `uiPart` envelope so the registered `catalog.stats-card` component renders inline — no fenced code block needed.',
  inputSchema: showStatsInput,
  requiredFeatures: STATS_REQUIRED_FEATURES,
  tags: ['read', 'catalog', 'stats', 'ui'],
  isMutation: false,
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input = showStatsInput.parse(rawInput)
    const em = resolveEm(ctx)

    // CatalogProductTag has no soft-delete column, so the `deletedAt: null`
    // filter (used for products + categories which DO have it) would throw
    // `Trying to query by not existing property CatalogProductTag.deletedAt`.
    // Build per-entity scopes that only include the fields that actually exist.
    const softDeleteScope = { ...scope.where, deletedAt: null }
    const recordAccess = resolveAiToolRecordReadGuard(ctx, STATS_REQUIRED_FEATURES)

    const [products, activeProducts, categories, tags] = await Promise.all([
      countReadableProducts(em, recordAccess, softDeleteScope),
      countReadableProducts(em, recordAccess, { ...softDeleteScope, isActive: true }),
      em.count(CatalogProductCategory, softDeleteScope),
      em.count(CatalogProductTag, scope.where),
    ])

    return {
      uiPart: {
        componentId: 'catalog.stats-card',
        payload: {
          products,
          activeProducts,
          categories,
          tags,
          generatedAt: new Date().toISOString(),
          note: input.note,
        },
      },
      // Plain-text mirror so the model can summarize what it just rendered
      // without parsing the UI part envelope itself.
      summary: `Catalog snapshot: ${products} products (${activeProducts} active), ${categories} categories, ${tags} tags.`,
    }
  },
}

export const statsAiTools: CatalogAiToolDefinition[] = [showStatsTool]

export default statsAiTools

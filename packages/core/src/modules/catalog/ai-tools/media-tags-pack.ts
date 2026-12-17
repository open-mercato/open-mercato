/**
 * `catalog.list_product_media` + `catalog.list_product_tags` (Phase 1 WS-C,
 * Step 3.10).
 *
 * Media tool returns metadata only — bytes flow through the Step 3.7
 * attachment bridge, not this enumeration. Tags tool mirrors the existing
 * `/api/catalog/tags` GET surface (feature-gated the same way).
 */
import { z } from 'zod'
import { isInAiToolScope, resolveAiToolScope } from '@open-mercato/core/modules/directory/utils/aiToolScope'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CatalogProductTag, CatalogProductTagAssignment } from '../data/entities'
import type { CatalogAiToolDefinition } from './types'
import { listProductMediaForAiTool, resolveEm } from './_shared'

const listProductMediaInput = z
  .object({
    productId: z.string().uuid().describe('Catalog product id (UUID).'),
    limit: z.number().int().min(1).max(100).optional().describe('Max rows (default 50, max 100).'),
    offset: z.number().int().min(0).optional().describe('Rows to skip (default 0).'),
  })
  .passthrough()

const listProductMediaTool: CatalogAiToolDefinition = {
  name: 'catalog.list_product_media',
  displayName: 'List product media',
  description:
    'Enumerate media attachments (metadata only) associated with a catalog product. Use the attachment bridge (Step 3.7) to fetch bytes.',
  inputSchema: listProductMediaInput,
  requiredFeatures: ['catalog.products.view'],
  tags: ['read', 'catalog'],
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input = listProductMediaInput.parse(rawInput)
    const limit = input.limit ?? 50
    const offset = input.offset ?? 0
    const { items, total } = await listProductMediaForAiTool(ctx, scope, input.productId, limit, offset)
    return {
      items: items.map((row) => ({
        id: row.id,
        fileName: row.fileName,
        mimeType: row.mimeType,
        fileSize: row.fileSize,
        url: row.url,
        storageDriver: row.storageDriver,
        partitionCode: row.partitionCode,
        entityId: row.entityId,
        recordId: row.recordId,
        organizationId: row.organizationId ?? null,
        tenantId: row.tenantId ?? null,
        createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
      })),
      total,
      limit,
      offset,
    }
  },
}

const listProductTagsInput = z
  .object({
    productId: z.string().uuid().describe('Catalog product id (UUID).'),
  })
  .passthrough()

const listProductTagsTool: CatalogAiToolDefinition = {
  name: 'catalog.list_product_tags',
  displayName: 'List product tags',
  description:
    'Enumerate tags assigned to a catalog product (label + slug). Returns { items, total }.',
  inputSchema: listProductTagsInput,
  requiredFeatures: ['catalog.products.view'],
  tags: ['read', 'catalog'],
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input = listProductTagsInput.parse(rawInput)
    const em = resolveEm(ctx)
    const where: Record<string, unknown> = { ...scope.where, product: input.productId }
    const assignments = await findWithDecryption<CatalogProductTagAssignment>(
      em,
      CatalogProductTagAssignment,
      where as any,
      { populate: ['tag'] as any } as any,
      scope,
    )
    const filtered = assignments.filter((assignment) => isInAiToolScope(assignment, scope))
    const items = filtered
      .map((assignment) => {
        const tag: CatalogProductTag | string | null = assignment.tag
        if (!tag || typeof tag === 'string') return null
        return { id: tag.id, label: tag.label, slug: tag.slug }
      })
      .filter((value): value is { id: string; label: string; slug: string } => value !== null)
    return { items, total: items.length }
  },
}

export const mediaTagsAiTools: CatalogAiToolDefinition[] = [listProductMediaTool, listProductTagsTool]

export default mediaTagsAiTools

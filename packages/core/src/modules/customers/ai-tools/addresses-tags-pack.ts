/**
 * `customers.list_addresses` + `customers.list_tags` (Phase 1 WS-C, Step 3.9).
 */
import type { FilterQuery } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { isInAiToolScope, resolveAiToolScope } from '@open-mercato/core/modules/directory/utils/aiToolScope'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveAiToolRecordReadGuard } from '@open-mercato/shared/lib/access/aiTool'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { CustomerAddress, CustomerTag } from '../data/entities'
import { canReadCustomerParents, resolveEm } from './_shared'
import { E } from '#generated/entities.ids.generated'
import type { CustomersAiToolDefinition } from './types'

const listAddressesInput = z.object({
  entityType: z.enum(['person', 'company']).describe('Parent entity kind.'),
  entityId: z.string().uuid().describe('Parent person/company entity id.'),
  limit: z.number().int().min(1).max(100).optional().describe('Max rows (default 100).'),
  offset: z.number().int().min(0).optional().describe('Rows to skip (default 0).'),
})

const listAddressesTool: CustomersAiToolDefinition = {
  name: 'customers.list_addresses',
  displayName: 'List addresses',
  description:
    'List addresses attached to a person or company (tenant + organization scoped). `entityType` is informational; the actual filter is by `entityId`.',
  inputSchema: listAddressesInput,
  // Addresses share the same route-level guard as activities in the existing
  // route handler (`customers.activities.view`).
  requiredFeatures: ['customers.activities.view'],
  tags: ['read', 'customers'],
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input = listAddressesInput.parse(rawInput)
    const em = resolveEm(ctx)
    const limit = input.limit ?? 100
    const offset = input.offset ?? 0
    if (scope.denyAll) return { entityType: input.entityType, entityId: input.entityId, items: [], total: 0, limit, offset }
    const access = resolveAiToolRecordReadGuard(ctx, listAddressesTool.requiredFeatures)
    if (!(await canReadCustomerParents(access, { entityId: input.entityId }))) {
      return { entityType: input.entityType, entityId: input.entityId, items: [], total: 0, limit, offset }
    }
    const where: FilterQuery<CustomerAddress> = { ...scope.where, entity: input.entityId }
    const [rows, total] = await Promise.all([
      findWithDecryption<CustomerAddress>(
        em,
        CustomerAddress,
        where,
        { limit, offset, orderBy: { isPrimary: 'desc', createdAt: 'desc' } },
        scope,
      ),
      em.count(CustomerAddress, where),
    ])
    const filtered = rows.filter((row) => isInAiToolScope(row, scope))
    const items = await access.projectRows(E.customers.customer_address, filtered.map((row) => ({
        id: row.id,
        name: row.name ?? null,
        purpose: row.purpose ?? null,
        companyName: row.companyName ?? null,
        addressLine1: row.addressLine1,
        addressLine2: row.addressLine2 ?? null,
        buildingNumber: row.buildingNumber ?? null,
        flatNumber: row.flatNumber ?? null,
        city: row.city ?? null,
        region: row.region ?? null,
        postalCode: row.postalCode ?? null,
        country: row.country ?? null,
        latitude: row.latitude ?? null,
        longitude: row.longitude ?? null,
        isPrimary: !!row.isPrimary,
        organizationId: row.organizationId ?? null,
        tenantId: row.tenantId ?? null,
        createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
      })))
    return {
      entityType: input.entityType,
      entityId: input.entityId,
      items,
      total,
      limit,
      offset,
    }
  },
}

const listTagsInput = z
  .object({
    q: z.string().trim().optional().describe('Fuzzy search against tag label / slug. Omit or leave empty to list all.'),
    limit: z.number().int().min(1).max(100).optional().describe('Max rows (default 100).'),
    offset: z.number().int().min(0).optional().describe('Rows to skip (default 0).'),
  })
  .passthrough()

const listTagsTool: CustomersAiToolDefinition = {
  name: 'customers.list_tags',
  displayName: 'List tags',
  description:
    'List available customer tags (slug, label, color, description) scoped to tenant + organization.',
  inputSchema: listTagsInput,
  // Tag administration routes require `customers.activities.*` in the
  // existing codebase; keep the same least-privilege view feature here.
  requiredFeatures: ['customers.activities.view'],
  tags: ['read', 'customers'],
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input = listTagsInput.parse(rawInput)
    const em = resolveEm(ctx)
    const limit = input.limit ?? 100
    const offset = input.offset ?? 0
    if (scope.denyAll) return { items: [], total: 0, limit, offset }
    const where: FilterQuery<CustomerTag> = { ...scope.where }
    if (input.q) {
      const pattern = `%${escapeLikePattern(input.q)}%`
      where.$or = [{ label: { $ilike: pattern } }, { slug: { $ilike: pattern } }]
    }
    const [rows, total] = await Promise.all([
      findWithDecryption<CustomerTag>(
        em,
        CustomerTag,
        where,
        { limit, offset, orderBy: { label: 'asc' } },
        scope,
      ),
      em.count(CustomerTag, where),
    ])
    const filtered = rows.filter((row) => isInAiToolScope(row, scope))
    return {
      items: filtered.map((row) => ({
        id: row.id,
        slug: row.slug,
        label: row.label,
        color: row.color ?? null,
        description: row.description ?? null,
        organizationId: row.organizationId ?? null,
        tenantId: row.tenantId ?? null,
      })),
      total,
      limit,
      offset,
    }
  },
}

export const addressesTagsAiTools: CustomersAiToolDefinition[] = [listAddressesTool, listTagsTool]

export default addressesTagsAiTools

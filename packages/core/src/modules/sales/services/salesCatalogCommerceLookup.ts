import { randomUUID } from 'node:crypto'
import type { FilterQuery } from '@mikro-orm/postgresql'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { buildScopedWhere } from '@open-mercato/shared/lib/api/crud'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { selectBuyerTaxRate } from '@open-mercato/core/modules/catalog/lib/buyerPriceDerivation'
import type { CatalogCommerceLookup } from '@open-mercato/core/modules/catalog/services/catalogCommerceLookup'
import { SalesChannel, SalesTaxRate } from '../data/entities'

export const salesCatalogCommerceLookup: CatalogCommerceLookup = {
  async loadTaxRate(em, scope, id) {
    const rate = await findOneWithDecryption(em, SalesTaxRate, { id, ...scope, deletedAt: null })
    return rate ? { id: rate.id, rate: rate.rate } : null
  },

  async loadDefaultTaxRate(em, scope) {
    const [rate] = await findWithDecryption(em, SalesTaxRate, { ...scope, deletedAt: null }, {
      limit: 1,
      orderBy: {
        isDefault: 'DESC',
        priority: 'ASC',
        rate: 'DESC',
        createdAt: 'ASC',
      },
    }, scope)
    return rate ? { id: rate.id, rate: rate.rate } : null
  },

  async resolveBuyerTaxRate(em, scope, context) {
    if (hasEnabledModulesRegistry() && !isModuleEnabled('sales')) return null
    const { customerGroupIds, channelId, date } = context
    const where: FilterQuery<SalesTaxRate> = {
      ...scope,
      deletedAt: null,
      productCategoryId: null,
      $and: [
        channelId ? { $or: [{ channelId: null }, { channelId }] } : { channelId: null },
        customerGroupIds.length
          ? { $or: [{ customerGroupId: null }, { customerGroupId: { $in: customerGroupIds } }] }
          : { customerGroupId: null },
      ],
    }
    const rates = await findWithDecryption(em, SalesTaxRate, where, undefined, scope)
    return selectBuyerTaxRate(rates, customerGroupIds, date)
  },

  async loadChannelLabels(em, scope, ids) {
    if (!scope.tenantId || ids.length === 0) return []
    const channels = await findWithDecryption(em, SalesChannel, buildScopedWhere({ id: { $in: ids } }, scope), {
      fields: ['id', 'name', 'code'],
    })
    return channels.map(({ id, name, code }) => ({ id, name, code }))
  },

  async ensureExampleChannel(em, scope, definition) {
    const existing = await findOneWithDecryption(em, SalesChannel, { ...scope, code: definition.code, deletedAt: null }, undefined, scope)
    if (existing) return { id: existing.id }
    const now = new Date()
    const channel = em.create(SalesChannel, {
      ...scope,
      ...definition,
      id: randomUUID(),
      status: 'active',
      isActive: true,
      metadata: { locale: 'en-US' },
      createdAt: now,
      updatedAt: now,
    })
    em.persist(channel)
    await em.flush()
    return { id: channel.id }
  },
}

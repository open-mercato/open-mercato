import { randomUUID } from 'node:crypto'
import type { FilterQuery } from '@mikro-orm/postgresql'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { buildScopedWhere } from '@open-mercato/shared/lib/api/crud'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { CatalogCommerceLookup } from '@open-mercato/core/modules/catalog/services/catalogCommerceLookup'
import { SalesChannel, SalesTaxRate } from '../data/entities'

function parseAmount(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null
  const numeric = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(numeric) ? numeric : null
}

type TaxRateCandidate = Pick<
  SalesTaxRate,
  'rate' | 'customerGroupId' | 'channelId' | 'priority' | 'isDefault' | 'code' | 'startsAt' | 'endsAt'
>

function compareTaxRates(left: TaxRateCandidate, right: TaxRateCandidate): number {
  const channelDiff = (right.channelId ? 1 : 0) - (left.channelId ? 1 : 0)
  if (channelDiff !== 0) return channelDiff
  const defaultDiff = (right.isDefault ? 1 : 0) - (left.isDefault ? 1 : 0)
  if (defaultDiff !== 0) return defaultDiff
  const priorityDiff = (right.priority ?? 0) - (left.priority ?? 0)
  if (priorityDiff !== 0) return priorityDiff
  return left.code < right.code ? -1 : left.code > right.code ? 1 : 0
}

/**
 * Same multi-group rule as the storefront's `selectStorefrontTaxRate`: `sales_tax_rates.customer_group_id`
 * is single-valued, so the rate of the highest-priority group (in `customerGroupIds` order) that
 * has one wins; otherwise the ungrouped rate applies.
 */
function selectBuyerTaxRate(rates: TaxRateCandidate[], customerGroupIds: string[], date: Date): number | null {
  const active = rates.filter(
    (rate) => (!rate.startsAt || rate.startsAt <= date) && (!rate.endsAt || rate.endsAt >= date),
  )
  const pick = (candidates: TaxRateCandidate[]): number | null => {
    if (!candidates.length) return null
    const [best] = [...candidates].sort(compareTaxRates)
    return parseAmount(best.rate)
  }
  for (const groupId of customerGroupIds) {
    const groupRate = pick(active.filter((rate) => rate.customerGroupId === groupId))
    if (groupRate !== null) return groupRate
  }
  return pick(active.filter((rate) => !rate.customerGroupId))
}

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

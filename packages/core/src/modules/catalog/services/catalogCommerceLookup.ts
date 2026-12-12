import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { tryResolve } from '../lib/tryResolve'

const CATALOG_COMMERCE_LOOKUP = 'catalogCommerceLookup'

export type CatalogCommerceScope = {
  tenantId: string
  organizationId: string
}

export type CatalogChannelLabelScope = {
  tenantId: string | null
  organizationId: string | null
  organizationIds?: string[]
}

type CatalogTaxRate = { id: string; rate: string | null }
type CatalogChannelLabel = { id: string; name: string; code?: string | null }

export type CatalogBuyerTaxContext = {
  channelId?: string | null
  customerGroupIds: string[]
  date: Date
}

export type CatalogExampleChannel = {
  code: string
  name: string
  description: string
  websiteUrl: string
  contactEmail: string
}

export type CatalogCommerceLookup = {
  loadTaxRate(em: EntityManager, scope: CatalogCommerceScope, id: string): Promise<CatalogTaxRate | null>
  loadDefaultTaxRate(em: EntityManager, scope: CatalogCommerceScope): Promise<CatalogTaxRate | null>
  resolveBuyerTaxRate(em: EntityManager, scope: CatalogCommerceScope, context: CatalogBuyerTaxContext): Promise<number | null>
  loadChannelLabels(em: EntityManager, scope: CatalogChannelLabelScope, ids: string[]): Promise<CatalogChannelLabel[]>
  ensureExampleChannel(em: EntityManager, scope: CatalogCommerceScope, definition: CatalogExampleChannel): Promise<{ id: string }>
}

export function registerCatalogCommerceLookup(container: AppContainer, lookup: CatalogCommerceLookup): void {
  container.register({ [CATALOG_COMMERCE_LOOKUP]: asValue(lookup) })
}

export function resolveCatalogCommerceLookup(container: Pick<AppContainer, 'resolve'>): CatalogCommerceLookup | undefined {
  if (hasEnabledModulesRegistry() && !isModuleEnabled('sales')) return undefined
  return tryResolve<CatalogCommerceLookup>(container, CATALOG_COMMERCE_LOOKUP)
}

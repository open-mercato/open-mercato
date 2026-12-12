import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '../lib/logger'

const logger = createLogger('shared').child({ component: 'analytics-registry' })

export type AggregateFunction = 'count' | 'sum' | 'avg' | 'min' | 'max'

export type { DateGranularity } from './analytics/granularity'

export type AnalyticsFieldType = 'numeric' | 'text' | 'uuid' | 'timestamp' | 'jsonb'

export type AnalyticsEntityTypeConfig = {
  tableName: string
  schema?: string
  dateField: string
  defaultScopeFields: string[]
  /**
   * Field name (a key of `fieldMappings`) holding the per-row currency of monetary
   * columns. Declaring it lets analytics consumers verify that the rows they aggregate
   * all carry one currency before labelling the result with it (#4676). Omit it for
   * entities whose amounts are not per-row denominated.
   */
  currencyField?: string
}

export type AnalyticsFieldMapping = {
  dbColumn: string
  type: AnalyticsFieldType
  /**
   * True when the column is encrypted at rest. Encrypted columns must never be
   * offered as a group-by dimension: grouping happens on the raw ciphertext,
   * which is opaque (and random-IV, so every row is its own group). Resolve the
   * decrypted value through a `labelResolvers` entry on the owning id instead.
   */
  encrypted?: boolean
}

export type AnalyticsLabelResolverConfig = {
  table: string
  idColumn: string
  labelColumn: string
}

export type AnalyticsEntityConfig = {
  entityId: string
  /**
   * Registered record entity id (for example `sales:sales_order`) behind this analytics source.
   * Record access providers are consulted with this id; when omitted it is derived from `tableName`.
   */
  recordEntityId?: string
  /**
   * ACL features the caller must ALL hold (wildcard-aware) to read this entity's
   * analytics. An EMPTY array makes the entity world-readable to every
   * authenticated dashboard user: the catalog lists it and the widget-data /
   * insights routes aggregate it for anyone. Always list the gating feature(s)
   * (e.g. the owning module's `*.view`) unless the data is deliberately public.
   */
  requiredFeatures: string[]
  /** @deprecated Scoped alternatives for existing grants. Migrate to requiredFeatures. earliest-removal=0.13.0 */
  legacyRequiredFeatures?: string[][]
  entityConfig: AnalyticsEntityTypeConfig
  fieldMappings: Record<string, AnalyticsFieldMapping>
  labelResolvers?: Record<string, AnalyticsLabelResolverConfig>
}

export type AnalyticsExampleScope = {
  tenantId: string
  organizationId: string
}

export type AnalyticsExampleOptions = {
  months?: number
  ordersPerMonth?: number
  customersCount?: number
  productsCount?: number
  dealsCount?: number
}

export type AnalyticsExampleResult = {
  orders: number
  customers: number
  products: number
  deals: number
}

export type AnalyticsExampleData = {
  id: string
  seed: (em: EntityManager, scope: AnalyticsExampleScope, options: AnalyticsExampleOptions) => Promise<AnalyticsExampleResult>
  debug: (em: EntityManager, scope: { tenantId: string; organizationId: string | null }, writeOutput: (...values: unknown[]) => void) => Promise<void>
}

export const ANALYTICS_WIDGET_SCOPE_FILTER = 'analyticsWidgetScopeFilter'

export type AnalyticsModuleConfig = {
  entities: AnalyticsEntityConfig[]
  exampleData?: AnalyticsExampleData
}

let _analyticsModuleConfigs: AnalyticsModuleConfig[] | null = null

export function registerAnalyticsModuleConfigs(configs: AnalyticsModuleConfig[]): void {
  if (_analyticsModuleConfigs !== null && process.env.NODE_ENV === 'development') {
    logger.debug('Analytics module configs re-registered (this may occur during HMR)')
  }
  _analyticsModuleConfigs = configs
}

export function getAnalyticsModuleConfigs(): AnalyticsModuleConfig[] {
  return _analyticsModuleConfigs ?? []
}

export function getAllAnalyticsEntityConfigs(): AnalyticsEntityConfig[] {
  const configs = getAnalyticsModuleConfigs()
  return configs.flatMap((moduleConfig) => moduleConfig.entities)
}

export function getAnalyticsEntityConfig(entityId: string): AnalyticsEntityConfig | null {
  const entities = getAllAnalyticsEntityConfigs()
  return entities.find((e) => e.entityId === entityId) ?? null
}

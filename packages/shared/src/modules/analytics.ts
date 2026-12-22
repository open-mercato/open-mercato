import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '../lib/logger'
import type { DashboardBlockQuery, DashboardWidgetSize } from './dashboard/widgets'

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
  /** Column read when `labelColumn` is empty for a row. */
  fallbackLabelColumn?: string
  /**
   * The label table is shared by every organization of the tenant (for example users), so the
   * lookup is scoped by tenant only instead of by the caller's organizations.
   */
  tenantScoped?: boolean
}

export type AnalyticsDateField = {
  /** Key of `fieldMappings` whose type is `timestamp`. */
  field: string
  labelKey: string
  labelFallback: string
}

export type AnalyticsFilterFieldKind = 'user' | 'option' | 'reference'

export type AnalyticsFilterField = {
  /** Unique within the entity. Dashboard block filters refer to it. */
  id: string
  /** Key of `fieldMappings`; with `via`, the local field holding the related record id. */
  field: string
  kind: AnalyticsFilterFieldKind
  labelKey: string
  labelFallback: string
  /**
   * Shared dimension id (letters, digits, `_` and `-` only). A dashboard view filter on that
   * dimension narrows every entity declaring it. Omit it for a field that belongs to this entity only.
   */
  dimension?: string
  /**
   * Narrow through a related analytics entity: the local `field` must be the id of a record of
   * `entityId` whose filter field `filterId` matches. The target is named by analytics entity id, so
   * the declaration is dropped when that module is not enabled.
   */
  via?: { entityId: string; filterId: string }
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
  /**
   * Dates a dashboard block may count by. `entityConfig.dateField` stays the default; list it here
   * too so it gets a label. Omit the list for an entity with a single date.
   */
  dateFields?: AnalyticsDateField[]
  /** Fields a dashboard user may filter by. Encrypted and `jsonb` fields are not accepted. */
  filterFields?: AnalyticsFilterField[]
  /** Where a dashboard sends the user to see the records behind a number. */
  records?: AnalyticsRecordsLink
}

/**
 * The owning module's list page for an analytics entity. With the two parameter names a dashboard
 * can pass its date range (ISO dates) so the list opens on the same period.
 */
export type AnalyticsRecordsLink = {
  href: string
  dateFromParam?: string
  dateToParam?: string
}

export type AnalyticsStarterViewBlock = {
  widgetId: string
  size: DashboardWidgetSize
  /** Features the block's data needs on top of the widget's own access. */
  dataFeatures?: string[]
  /** A block the view exists for; the view is offered only when at least one of them is visible. */
  primary?: boolean
  /** Title written into the block's settings, in the caller's locale at the time the view is created. */
  titleKey?: string
  titleFallback?: string
  settings?: Record<string, unknown>
  query?: DashboardBlockQuery
}

/**
 * A dashboard view a module ships for its users. It is offered once per user layout: a new layout
 * starts with it, a layout the user never changed gets it in front, and it becomes the view that opens.
 */
export type AnalyticsStarterView = {
  /** Stable key, recorded with a layout once the view was offered to it. */
  id: string
  nameKey: string
  nameFallback: string
  blocks: AnalyticsStarterViewBlock[]
}

export type AnalyticsAttentionSeverity = 'high' | 'medium' | 'low'

export type AnalyticsAttentionFilter = {
  field: string
  operator: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'not_in' | 'is_null' | 'is_not_null'
  value?: string | number | boolean | Array<string | number | boolean>
}

/**
 * Declarative "needs attention" rule evaluated by the dashboards module as a count over an
 * analytics entity of the same module. No code runs from the rule itself: the count goes
 * through the governed widget-data path, so tenant/organization scoping and the entity's
 * `requiredFeatures` apply exactly as they do for charts.
 */
export type AnalyticsAttentionRule = {
  id: string
  entityId: string
  /** Extra features required on top of the entity's own `requiredFeatures`. */
  requiredFeatures?: string[]
  /** i18n key of the label; `{count}` is interpolated. */
  labelKey: string
  labelFallback: string
  severity: AnalyticsAttentionSeverity
  filters?: AnalyticsAttentionFilter[]
  /** Only count records whose timestamp field is older than `hours` (0 = in the past). */
  olderThan?: { field: string; hours: number }
  /** Backend list the "review" action opens. */
  href: string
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
  attention?: AnalyticsAttentionRule[]
  exampleData?: AnalyticsExampleData
  starterViews?: AnalyticsStarterView[]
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

export function getAllAnalyticsAttentionRules(): AnalyticsAttentionRule[] {
  return getAnalyticsModuleConfigs().flatMap((moduleConfig) => moduleConfig.attention ?? [])
}

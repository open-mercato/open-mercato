import type {
  AnalyticsEntityConfig,
  AnalyticsEntityTypeConfig,
  AnalyticsFieldMapping,
  AnalyticsLabelResolverConfig,
  AnalyticsModuleConfig,
} from '@open-mercato/shared/modules/analytics'
import { getAnalyticsModuleConfigs } from '@open-mercato/shared/modules/analytics'
import { readLegacyFeatureSets } from '@open-mercato/shared/security/featurePolicy'
import { assertSafeIdentifier, hasOwnProperty, readOwnProperty } from '../lib/identifiers'

export interface AnalyticsRegistry {
  getAllEntityConfigs(): AnalyticsEntityConfig[]
  getEntityConfig(entityId: string): AnalyticsEntityConfig | null
  isValidEntityType(entityId: string): boolean
  getEntityTypeConfig(entityId: string): AnalyticsEntityTypeConfig | null
  getFieldMapping(entityId: string, field: string): AnalyticsFieldMapping | null
  getRequiredFeatures(entityId: string): string[] | null
  /** @deprecated Scoped alternatives for existing grants. Migrate to getRequiredFeatures. earliest-removal=0.13.0 */
  getLegacyRequiredFeatures?(entityId: string): string[][]
  getLabelResolverConfig(entityId: string, field: string): AnalyticsLabelResolverConfig | null
  getAllFieldMappings(entityId: string): Record<string, AnalyticsFieldMapping> | null
}

function normalizeFieldMapping(mapping: unknown): AnalyticsFieldMapping | null {
  if (!mapping || typeof mapping !== 'object') return null
  const candidate = mapping as AnalyticsFieldMapping
  const dbColumn = assertSafeIdentifier(readOwnProperty(candidate, 'dbColumn'), 'column name')
  const type = readOwnProperty(candidate, 'type')
  if (typeof type !== 'string') return null
  const normalized = Object.create(null) as AnalyticsFieldMapping
  normalized.dbColumn = dbColumn
  normalized.type = type
  return normalized
}

function readRequiredFeatures(config: AnalyticsEntityConfig): string[] | null {
  const features = readOwnProperty(config, 'requiredFeatures')
  if (!Array.isArray(features)) return null
  for (const feature of features) {
    if (typeof feature !== 'string' || !feature) return null
  }
  return features
}

export class DefaultAnalyticsRegistry implements AnalyticsRegistry {
  private configs: AnalyticsModuleConfig[]
  private entityConfigMap: Map<string, AnalyticsEntityConfig>

  constructor(configs?: AnalyticsModuleConfig[]) {
    this.configs = configs ?? getAnalyticsModuleConfigs()
    this.entityConfigMap = new Map()
    this.buildEntityConfigMap()
  }

  private buildEntityConfigMap(): void {
    for (const moduleConfig of this.configs) {
      const entities = readOwnProperty(moduleConfig, 'entities')
      if (!Array.isArray(entities)) continue
      for (const entityConfig of entities) {
        const entityId = readOwnProperty(entityConfig, 'entityId')
        if (typeof entityId !== 'string' || !entityId) continue
        this.entityConfigMap.set(entityId, entityConfig)
      }
    }
  }

  getAllEntityConfigs(): AnalyticsEntityConfig[] {
    return Array.from(this.entityConfigMap.values()).filter((config) => readRequiredFeatures(config) !== null)
  }

  getEntityConfig(entityId: string): AnalyticsEntityConfig | null {
    const config = this.entityConfigMap.get(entityId)
    return config && readRequiredFeatures(config) !== null ? config : null
  }

  isValidEntityType(entityId: string): boolean {
    return this.getEntityConfig(entityId) !== null
  }

  getEntityTypeConfig(entityId: string): AnalyticsEntityTypeConfig | null {
    const config = this.getEntityConfig(entityId)
    const entityConfig = readOwnProperty(config, 'entityConfig')
    if (!entityConfig || typeof entityConfig !== 'object') return null

    const tableName = assertSafeIdentifier(readOwnProperty(entityConfig, 'tableName'), 'table name')
    const schema = readOwnProperty(entityConfig, 'schema')
    if (schema !== undefined) {
      assertSafeIdentifier(schema, 'schema name')
    }

    const normalized = Object.create(null) as AnalyticsEntityTypeConfig
    normalized.tableName = tableName
    normalized.dateField = readOwnProperty(entityConfig, 'dateField') as string
    normalized.defaultScopeFields = readOwnProperty(entityConfig, 'defaultScopeFields') as string[]
    if (schema !== undefined) {
      normalized.schema = schema
    }
    const currencyField = readOwnProperty(entityConfig, 'currencyField')
    if (currencyField !== undefined) {
      normalized.currencyField = currencyField
    }
    return normalized
  }

  getFieldMapping(entityId: string, field: string): AnalyticsFieldMapping | null {
    const config = this.getEntityConfig(entityId)
    const fieldMappings = readOwnProperty(config, 'fieldMappings')
    if (!fieldMappings || typeof fieldMappings !== 'object') return null
    if (!hasOwnProperty(fieldMappings, field)) return null
    return normalizeFieldMapping(fieldMappings[field])
  }

  getRequiredFeatures(entityId: string): string[] | null {
    const config = this.entityConfigMap.get(entityId)
    return config ? readRequiredFeatures(config) : null
  }

  /** @deprecated Scoped alternatives for existing grants. Migrate to getRequiredFeatures. earliest-removal=0.13.0 */
  getLegacyRequiredFeatures(entityId: string): string[][] {
    return readLegacyFeatureSets(readOwnProperty(this.getEntityConfig(entityId), 'legacyRequiredFeatures'))
  }

  getLabelResolverConfig(entityId: string, field: string): AnalyticsLabelResolverConfig | null {
    const config = this.getEntityConfig(entityId)
    const labelResolvers = readOwnProperty(config, 'labelResolvers')
    if (!labelResolvers || typeof labelResolvers !== 'object') return null
    if (!hasOwnProperty(labelResolvers, field)) return null
    const resolver = labelResolvers[field]
    if (!resolver || typeof resolver !== 'object') return null

    const table = assertSafeIdentifier(readOwnProperty(resolver, 'table'), 'table name')
    const idColumn = assertSafeIdentifier(readOwnProperty(resolver, 'idColumn'), 'id column')
    const labelColumn = assertSafeIdentifier(readOwnProperty(resolver, 'labelColumn'), 'label column')
    const normalized = Object.create(null) as AnalyticsLabelResolverConfig
    normalized.table = table
    normalized.idColumn = idColumn
    normalized.labelColumn = labelColumn
    const fallbackLabelColumn = readOwnProperty(resolver, 'fallbackLabelColumn')
    if (fallbackLabelColumn !== undefined) {
      normalized.fallbackLabelColumn = assertSafeIdentifier(fallbackLabelColumn, 'fallback label column')
    }
    if (readOwnProperty(resolver, 'tenantScoped') === true) normalized.tenantScoped = true
    return normalized
  }

  getAllFieldMappings(entityId: string): Record<string, AnalyticsFieldMapping> | null {
    const config = this.getEntityConfig(entityId)
    const fieldMappings = readOwnProperty(config, 'fieldMappings')
    if (!fieldMappings || typeof fieldMappings !== 'object') return null
    const normalized = Object.create(null) as Record<string, AnalyticsFieldMapping>
    for (const key of Object.keys(fieldMappings)) {
      const mapping = normalizeFieldMapping(fieldMappings[key])
      if (mapping) {
        normalized[key] = mapping
      }
    }
    return normalized
  }
}

export function createAnalyticsRegistry(configs?: AnalyticsModuleConfig[]): AnalyticsRegistry {
  return new DefaultAnalyticsRegistry(configs)
}

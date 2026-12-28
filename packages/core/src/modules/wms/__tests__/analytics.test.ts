import { analyticsConfig } from '../analytics'

function toSnakeCase(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
}

describe('wms analytics config', () => {
  it('registers movements, reservations and lots behind the WMS view feature', () => {
    expect(analyticsConfig.entities.map((entity) => entity.entityId)).toEqual([
      'wms:inventory_movements',
      'wms:inventory_reservations',
      'wms:inventory_lots',
    ])
    for (const entity of analyticsConfig.entities) {
      expect(entity.requiredFeatures).toEqual(['wms.view'])
      expect(entity.entityConfig.defaultScopeFields).toEqual(['tenant_id', 'organization_id'])
      expect(Object.values(entity.fieldMappings).map((mapping) => mapping.dbColumn)).toContain(entity.entityConfig.dateField)
    }
  })

  it('maps every field to the snake_case column of the same name', () => {
    for (const entity of analyticsConfig.entities) {
      for (const [field, mapping] of Object.entries(entity.fieldMappings)) {
        expect(mapping.dbColumn).toBe(toSnakeCase(field))
      }
    }
  })

  it('keeps stock balances out, because a date range would drop most of a snapshot', () => {
    expect(analyticsConfig.entities.some((entity) => entity.entityConfig.tableName === 'wms_inventory_balances')).toBe(false)
  })

  it('builds attention rules only from mapped fields and skips deleted rows', () => {
    const rules = analyticsConfig.attention ?? []
    expect(rules.map((rule) => rule.id)).toEqual(['wms.lots.expiredAvailable', 'wms.reservations.stale', 'wms.reservations.pastExpiry'])
    for (const rule of rules) {
      const entity = analyticsConfig.entities.find((candidate) => candidate.entityId === rule.entityId)
      expect(entity).toBeDefined()
      const fields = Object.keys(entity?.fieldMappings ?? {})
      for (const filter of rule.filters ?? []) expect(fields).toContain(filter.field)
      if (rule.olderThan) expect(fields).toContain(rule.olderThan.field)
      expect(rule.filters).toContainEqual({ field: 'deletedAt', operator: 'is_null' })
      expect(rule.href.startsWith('/backend/wms/')).toBe(true)
    }
  })
})

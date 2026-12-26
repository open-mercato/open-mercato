/** @jest-environment node */

import { MetadataStorage } from '@mikro-orm/core'
import { registerResponseEnrichers, getEnricherWatchedTables } from '@open-mercato/shared/lib/crud/enricher-registry'
import { enrichers as wmsSalesEnrichers } from '../modules/wms_sales/data/enrichers'
import { enrichers as integrationsEnrichers } from '../modules/integrations/data/enrichers'
import { enrichers as shippingCarriersEnrichers } from '../modules/shipping_carriers/data/enrichers'
import { enrichers as salesEnrichers } from '../modules/sales/data/enrichers'
import { enrichers as wmsEnrichers } from '../modules/wms/data/enrichers'
// Import entity modules so MikroORM decorator metadata is populated for every watched table.
import '../modules/wms/data/entities'
import '../modules/integrations/data/entities'
import '../modules/shipping_carriers/data/entities'
import '../modules/catalog/data/entities'

describe('presenceGuard watched tables schema metadata parity', () => {
  afterAll(() => {
    registerResponseEnrichers([])
  })

  it('verifies every watched table declared across adopting enrichers has organization_id, tenant_id, and deleted_at columns', () => {
    registerResponseEnrichers([
      { moduleId: 'wms_sales', enrichers: wmsSalesEnrichers },
      { moduleId: 'integrations', enrichers: integrationsEnrichers },
      { moduleId: 'shipping_carriers', enrichers: shippingCarriersEnrichers },
      { moduleId: 'sales', enrichers: salesEnrichers },
      { moduleId: 'wms', enrichers: wmsEnrichers },
    ])

    const watchedTables = Array.from(getEnricherWatchedTables())
    expect(watchedTables.length).toBeGreaterThanOrEqual(9)

    const allMetadata = Object.values(MetadataStorage.getMetadata())
    const metadataByClassName = new Map<string, (typeof allMetadata)[number]>()
    for (const meta of allMetadata) {
      if (meta.className) metadataByClassName.set(meta.className, meta)
      if (meta.class?.name) metadataByClassName.set(meta.class.name, meta)
    }

    const collectColumns = (meta: (typeof allMetadata)[number]): Set<string> => {
      const columns = new Set<string>()
      let currentMeta: (typeof allMetadata)[number] | undefined = meta
      let currentClass: unknown = meta.class
      const visited = new Set<unknown>()

      while (currentMeta && !visited.has(currentMeta)) {
        visited.add(currentMeta)
        for (const [propKey, prop] of Object.entries(currentMeta.properties ?? {})) {
          for (const fieldName of prop.fieldNames ?? []) {
            columns.add(fieldName)
          }
          if (prop.fieldName) columns.add(prop.fieldName)
          if (prop.name) columns.add(prop.name)
          if (propKey === 'organizationId') columns.add('organization_id')
          if (propKey === 'tenantId') columns.add('tenant_id')
          if (propKey === 'deletedAt') columns.add('deleted_at')
        }
        const parentClass =
          typeof currentClass === 'function' ? Object.getPrototypeOf(currentClass) : null
        currentClass = parentClass
        const parentName =
          typeof parentClass === 'function' && parentClass.name ? parentClass.name : null
        currentMeta = parentName ? metadataByClassName.get(parentName) : undefined
      }

      return columns
    }

    const metadataByTable = new Map<string, Set<string>>()
    for (const meta of allMetadata) {
      const tableName = meta.tableName ?? meta.collection
      if (!tableName) continue
      metadataByTable.set(tableName, collectColumns(meta))
    }

    for (const tableName of watchedTables) {
      const columns = metadataByTable.get(tableName)
      expect(columns).toBeDefined()
      expect(columns?.has('organization_id')).toBe(true)
      expect(columns?.has('tenant_id')).toBe(true)
      expect(columns?.has('deleted_at')).toBe(true)
    }
  })
})

import {
  encodeCatalogInventoryProfileIntent,
  tryDecodeCatalogInventoryProfileIntent,
} from '../catalogInventoryProfileIntent'

describe('tryDecodeCatalogInventoryProfileIntent', () => {
  it('treats an absent header as no intent', () => {
    expect(tryDecodeCatalogInventoryProfileIntent(undefined)).toEqual({ ok: true, intent: null })
    expect(tryDecodeCatalogInventoryProfileIntent('  ')).toEqual({ ok: true, intent: null })
  })

  it('decodes a well-formed intent', () => {
    const intent = { sourceEntityId: 'catalog:catalog_product', manageInventory: false }
    expect(tryDecodeCatalogInventoryProfileIntent(encodeCatalogInventoryProfileIntent(intent))).toEqual({ ok: true, intent })
  })

  it.each([
    ['broken percent-encoding', '%E0%A4%A'],
    ['text that is not JSON', encodeURIComponent('not json')],
    ['JSON outside the intent schema', encodeURIComponent(JSON.stringify({ sourceEntityId: 123, manageInventory: false }))],
  ])('reports %s as an invalid intent instead of throwing', (_label, header) => {
    expect(tryDecodeCatalogInventoryProfileIntent(header)).toEqual({
      ok: false,
      messageKey: 'wms.widgets.catalog.inventoryProfile.errors.invalidIntent',
    })
  })

  it('reports the schema rule key when a managed intent breaks a profile rule', () => {
    const header = encodeCatalogInventoryProfileIntent({
      sourceEntityId: 'catalog:catalog_product',
      manageInventory: true,
      defaultUom: 'pcs',
    })
    expect(tryDecodeCatalogInventoryProfileIntent(header)).toEqual({
      ok: false,
      messageKey: 'wms.widgets.catalog.inventoryProfile.errors.strategyRequired',
    })
  })

  it.each(['reorderPoint', 'safetyStock'] as const)('reports the non-negative key for a negative %s', (field) => {
    const header = encodeCatalogInventoryProfileIntent({
      sourceEntityId: 'catalog:catalog_product',
      manageInventory: true,
      defaultUom: 'pcs',
      defaultStrategy: 'fifo',
      [field]: -1,
    })
    expect(tryDecodeCatalogInventoryProfileIntent(header)).toEqual({
      ok: false,
      messageKey: 'wms.widgets.catalog.inventoryProfile.errors.nonNegative',
    })
  })

  it('reports an invalid intent when a rule breaks alongside a malformed field', () => {
    const header = encodeURIComponent(JSON.stringify({
      sourceEntityId: 123,
      manageInventory: true,
      defaultUom: 'u'.repeat(33),
      defaultStrategy: 'fifo',
    }))
    expect(tryDecodeCatalogInventoryProfileIntent(header)).toEqual({
      ok: false,
      messageKey: 'wms.widgets.catalog.inventoryProfile.errors.invalidIntent',
    })
  })

  it('reports the length key when the default UOM is over 32 characters', () => {
    const header = encodeCatalogInventoryProfileIntent({
      sourceEntityId: 'catalog:catalog_product',
      manageInventory: true,
      defaultUom: 'u'.repeat(33),
      defaultStrategy: 'fifo',
    })
    expect(tryDecodeCatalogInventoryProfileIntent(header)).toEqual({
      ok: false,
      messageKey: 'wms.widgets.catalog.inventoryProfile.errors.defaultUomTooLong',
    })
  })
})

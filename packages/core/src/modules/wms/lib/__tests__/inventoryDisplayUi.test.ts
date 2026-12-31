import {
  createInventoryQuantityFormatter,
  formatCatalogProductLabel,
  formatCatalogVariantLabel,
  formatInventoryDateTime,
  formatInventoryMovementActivitySubtitle,
  formatInventoryQuantity,
  formatReservationSourceLabel,
  inventoryLocationTypeLabel,
  inventoryMovementReasonLabel,
  inventoryMovementTypeLabel,
  inventoryReferenceTypeLabel,
  inventoryReservationSourceTypeLabel,
  inventoryReservationStatusLabel,
  resolveInventoryReservationDisplayStatus,
} from '../inventoryDisplayUi'

describe('inventoryDisplayUi', () => {
  const t = (key: string, fallback?: string) => fallback ?? key

  it('formats inventory quantities with locale-aware grouping and trimmed decimals', () => {
    const formatter = createInventoryQuantityFormatter('en-US')
    expect(formatInventoryQuantity(5, formatter)).toBe('5')
    expect(formatInventoryQuantity('5.0000', formatter)).toBe('5')
    expect(formatInventoryQuantity('5.25', formatter)).toBe('5.25')
  })

  it.each([
    ['en-US', '0.0001', '1.2346'],
    ['pl-PL', '0,0001', '1,2346'],
  ])('preserves the ledger scale in %s quantity displays', (locale, smallest, receipt) => {
    const formatter = createInventoryQuantityFormatter(locale)
    expect(formatInventoryQuantity('0.0001', formatter)).toBe(smallest)
    expect(formatInventoryQuantity('1.2346', formatter)).toBe(receipt)
    expect(formatInventoryQuantity('5.0000', formatter)).toBe('5')
  })

  it('formats inventory date-times and rejects invalid values', () => {
    const formatter = new Intl.DateTimeFormat('en-US', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
    const formatted = formatInventoryDateTime('2026-06-15T14:30:00.000Z', formatter)
    expect(formatted).not.toBe('—')
    expect(formatInventoryDateTime(null, formatter)).toBe('—')
    expect(formatInventoryDateTime('not-a-date', formatter)).toBe('—')
  })

  it('builds catalog labels from enriched fields', () => {
    expect(formatCatalogProductLabel({
      product_title: 'Widget',
      product_sku: 'W-1',
      catalog_product_id: 'prod-1',
    })).toBe('Widget (W-1)')
    expect(formatCatalogVariantLabel({
      variant_name: 'Red',
      variant_sku: 'RED-1',
      catalog_variant_id: 'var-1',
    })).toBe('Red (RED-1)')
  })

  it('translates movement, reference, reservation, and source labels', () => {
    expect(inventoryMovementTypeLabel('transfer', t)).toBe('Move')
    expect(inventoryReferenceTypeLabel('so', t)).toBe('Sales order')
    expect(inventoryReservationStatusLabel('active', t)).toBe('Active')
    expect(inventoryReservationSourceTypeLabel('order', t)).toBe('Sales order')
    expect(inventoryReservationSourceTypeLabel('checkout', t)).toBe('Checkout')
  })

  it('translates location types through the shared location type keys', () => {
    const translations: Record<string, string> = { 'wms.backend.location.types.rack': 'Regał' }
    const translate = (key: string, fallback?: string) => translations[key] ?? fallback ?? key
    expect(inventoryLocationTypeLabel('rack', translate)).toBe('Regał')
    expect(inventoryLocationTypeLabel('staging', t)).toBe('Staging')
    expect(inventoryLocationTypeLabel('custom_type', t)).toBe('custom_type')
    expect(inventoryLocationTypeLabel(null, t)).toBe('—')
    expect(inventoryLocationTypeLabel('  ', t)).toBe('—')
  })

  it('formats reservation source without exposing raw UUIDs', () => {
    expect(formatReservationSourceLabel({
      source_type: 'order',
      source_id: '00000000-0000-4000-8000-000000000001',
      source_label: 'SO-1042',
    }, t)).toBe('Sales order · SO-1042')
    expect(formatReservationSourceLabel({
      source_type: 'manual',
      source_id: '00000000-0000-4000-8000-000000000001',
    }, t)).toBe('Manual')
  })

  it('prefers stable reasonCode over a locale-baked free-text reason', () => {
    expect(inventoryMovementReasonLabel({
      reasonCode: 'found',
      reason: 'Znaleziony towar',
      movementType: 'adjust',
    }, t)).toBe('Found stock')
    expect(inventoryMovementReasonLabel({
      reasonCode: null,
      reason: 'cycle_count',
      movementType: 'cycle_count',
    }, t)).toBe('Cycle count')
    expect(inventoryMovementReasonLabel({
      reasonCode: null,
      reason: 'Custom auditor note',
      movementType: 'adjust',
    }, t)).toBe('Custom auditor note')
  })

  it('formats ASN receive activity without exposing idempotency UUIDs', () => {
    expect(formatInventoryMovementActivitySubtitle({
      reasonCode: 'asn_receive',
      movementType: 'receipt',
      referenceType: 'po',
      referenceId: 'e351bb6a-3d96-4a1b-8c2d-1234567890ab',
      referenceLabel: 'ASN-1042',
    }, t)).toBe('Receive (from ASN) · ASN-1042')

    expect(formatInventoryMovementActivitySubtitle({
      reasonCode: null,
      movementType: 'receipt',
      referenceType: 'po',
      referenceId: 'e351bb6a-3d96-4a1b-8c2d-1234567890ab',
      source: 'asn_receive',
      referenceLabel: 'ASN-1042',
    }, t)).toBe('Receive (from ASN) · ASN-1042')

    expect(formatInventoryMovementActivitySubtitle({
      reasonCode: null,
      movementType: 'receipt',
      referenceType: 'po',
      referenceId: 'e351bb6a-3d96-4a1b-8c2d-1234567890ab',
      source: 'asn_receive',
    }, t)).toBe('Receive (from ASN)')

    expect(formatInventoryMovementActivitySubtitle({
      reasonCode: null,
      reason: null,
      movementType: 'receipt',
      referenceType: 'manual',
      referenceId: '88888888-8888-4888-8888-888888888888',
    }, t)).toBe('Manual')
  })

  it('shows an active allocated reservation as allocated', () => {
    expect(resolveInventoryReservationDisplayStatus({ status: 'active', allocation_state: 'allocated' })).toBe('allocated')
    expect(resolveInventoryReservationDisplayStatus({ status: 'active', allocation_state: 'reserved' })).toBe('active')
    expect(resolveInventoryReservationDisplayStatus({ status: 'active' })).toBe('active')
    expect(resolveInventoryReservationDisplayStatus({ status: 'released', allocation_state: 'allocated' })).toBe('released')
    expect(resolveInventoryReservationDisplayStatus({ status: null })).toBe('')
    expect(inventoryReservationStatusLabel('allocated', t)).toBe('Allocated')
  })
})

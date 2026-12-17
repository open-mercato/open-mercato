import { CUSTOMER_ADDRESS_FIELD_HOST, SALES_ADDRESS_FIELD_HOST, isAddressCustomFieldHost } from '@open-mercato/shared/modules/entities/address-field-hosts'

export { CUSTOMER_ADDRESS_FIELD_HOST, SALES_ADDRESS_FIELD_HOST, isAddressCustomFieldHost }

const reservedAddressKeys = new Set([
  'id', 'entityid', 'customerid', 'customerentityid', 'customeraddressid', 'documentid', 'documentkind',
  'orderid', 'quoteid', 'tenantid', 'organizationid', 'createdat', 'updatedat', 'deletedat', 'isactive',
  'name', 'label', 'purpose', 'companyname', 'recipientname', 'addressline1', 'addressline2', 'buildingnumber',
  'flatnumber', 'city', 'region', 'postalcode', 'country', 'latitude', 'longitude', 'isprimary', 'phone', 'taxid',
  'taxidtype', 'customvalues', 'addresscustomvalues', 'customfields', 'constructor', 'prototype', 'proto',
])

export function isReservedAddressCustomFieldKey(key: string): boolean {
  return reservedAddressKeys.has(key.replace(/[_-]/g, '').toLowerCase())
}

export function isSupportedAddressCustomField(key: string, kind: string): boolean {
  return !isReservedAddressCustomFieldKey(key) && kind !== 'attachment'
}

export function acceptsAddressCustomFieldValue(
  kind: string,
  config: { multi?: unknown; options?: unknown },
  value: unknown,
): boolean {
  if (value == null) return true
  if (Array.isArray(value) && config.multi !== true) return false
  const values = Array.isArray(value) ? value : [value]
  const options = Array.isArray(config.options)
    ? config.options.map((option: unknown) => (
      option && typeof option === 'object' && 'value' in option ? option.value : option
    ))
    : []
  return values.every((entry) => {
    if (kind === 'boolean') return typeof entry === 'boolean'
    if (kind === 'integer' || kind === 'float') {
      if (typeof entry !== 'number' && (typeof entry !== 'string' || entry.trim() === '')) return false
      const number = Number(entry)
      return kind === 'integer' ? Number.isSafeInteger(number) : Number.isFinite(number)
    }
    if (kind === 'select' && options.length) {
      return options.some((option: unknown) => String(option) === String(entry))
    }
    if (kind === 'date' || kind === 'datetime') return typeof entry === 'string' && Number.isFinite(Date.parse(entry))
    if (kind === 'text' || kind === 'multiline' || kind === 'phone') return typeof entry === 'string'
    return typeof entry === 'string' || typeof entry === 'number'
  })
}

function hasAddressValues(entityType: string | null | undefined) {
  return entityType === CUSTOMER_ADDRESS_FIELD_HOST || entityType === SALES_ADDRESS_FIELD_HOST
    || entityType === 'sales:sales_order' || entityType === 'sales:sales_quote'
}

export function isAddressValuesIndexField(entityType: string | null | undefined, field: string): boolean {
  if (!hasAddressValues(entityType)) return false
  const fieldKey = field.toLowerCase().replace(/^l10n:[^:]+:/, '')
  if (fieldKey.startsWith('cf:') || fieldKey.startsWith('cf_')) {
    return isAddressCustomFieldHost(entityType)
  }
  const normalizedField = fieldKey.split(':').at(-1)?.replace(/_/g, '')
  if (isAddressCustomFieldHost(entityType)) {
    return normalizedField === 'customvalues'
  }
  return normalizedField === 'addresscustomvalues'
}

export function omitAddressIndexValues(entityType: string | undefined, fields: Record<string, unknown>): Record<string, unknown> {
  if (!hasAddressValues(entityType)) return fields
  return Object.fromEntries(Object.entries(fields).filter(([key]) => !isAddressValuesIndexField(entityType, key)))
}

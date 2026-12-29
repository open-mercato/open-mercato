export const CUSTOMER_ADDRESS_FIELD_HOST = 'customers:customer_address'
export const SALES_ADDRESS_FIELD_HOST = 'sales:sales_document_address'

export function isAddressCustomFieldHost(entityId: string): boolean {
  return entityId === CUSTOMER_ADDRESS_FIELD_HOST || entityId === SALES_ADDRESS_FIELD_HOST
}

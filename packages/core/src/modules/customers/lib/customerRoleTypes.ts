import type { DictionaryEntryOption } from '@open-mercato/core/modules/dictionaries/lib/clientEntries'

/** Staff responsible for a company or person, stored on `customer_entity_roles.role_type`. */
export const CUSTOMER_ROLE_TYPE_KIND = 'customer_role_type'
export const CUSTOMER_ROLE_TYPE_ROUTE_KIND = 'customer-role-types'

/** What a contact does at a company, stored on `customer_person_company_roles.role_value`. */
export const PERSON_COMPANY_ROLE_KIND = 'person_company_role'
export const PERSON_COMPANY_ROLE_ROUTE_KIND = 'person-company-roles'

export function isRoleTypeKind(kind: string): boolean {
  return kind === CUSTOMER_ROLE_TYPE_KIND || kind === PERSON_COMPANY_ROLE_KIND
}

export function isRoleTypeRouteKind(kind: string): boolean {
  return kind === CUSTOMER_ROLE_TYPE_ROUTE_KIND || kind === PERSON_COMPANY_ROLE_ROUTE_KIND
}

export type CustomerRoleTypeSeed = {
  value: string
  label: string
  color: string | null
  icon: string | null
}

export const DEFAULT_CUSTOMER_ROLE_TYPES: CustomerRoleTypeSeed[] = [
  { value: 'sales_owner', label: 'Sales Owner', color: '#2563eb', icon: 'lucide:briefcase' },
  { value: 'service_owner', label: 'Service Owner', color: '#16a34a', icon: 'lucide:headphones' },
  { value: 'account_manager', label: 'Account Manager', color: '#f59e0b', icon: 'lucide:user-check' },
]

export function createDefaultCustomerRoleTypeOptions(): DictionaryEntryOption[] {
  return DEFAULT_CUSTOMER_ROLE_TYPES.map((entry) => ({
    id: `default:${entry.value}`,
    value: entry.value,
    label: entry.label,
    color: entry.color,
    icon: entry.icon,
  }))
}

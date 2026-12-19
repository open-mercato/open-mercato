import {
  ICON_LIBRARY,
  ICON_SUGGESTIONS,
  type IconOption,
  type DictionaryDisplayEntry,
  type DictionaryMap,
  createDictionaryMap,
  normalizeDictionaryEntries,
  DictionaryValue,
  renderDictionaryColor,
  renderDictionaryIcon,
} from '@open-mercato/core/modules/dictionaries/components/dictionaryAppearance'
import { COMPANY_CONTACT_TYPES_ROUTE_KIND, PERSON_CONTACT_TYPES_ROUTE_KIND } from './contactPoints/constants'
import { COMPANY_RELATIONSHIP_TYPE_ROUTE_KIND } from './companyRelationshipTypeConstants'
import { DEAL_TYPE_ROUTE_KIND } from './dealTypeConstants'
import { RELATIONSHIP_HEALTH_ROUTE_KIND } from './relationshipHealthConstants'

export const CUSTOMER_DICTIONARY_KINDS = [
  'statuses',
  'sources',
  'lifecycle-stages',
  'address-types',
  'activity-types',
  'deal-statuses',
  DEAL_TYPE_ROUTE_KIND,
  'pipeline-stages',
  'job-titles',
  'industries',
  'temperature',
  'renewal-quarters',
  RELATIONSHIP_HEALTH_ROUTE_KIND,
  'person-company-roles',
  'interaction-statuses',
  PERSON_CONTACT_TYPES_ROUTE_KIND,
  COMPANY_CONTACT_TYPES_ROUTE_KIND,
  COMPANY_RELATIONSHIP_TYPE_ROUTE_KIND,
] as const

export type CustomerDictionaryKind = typeof CUSTOMER_DICTIONARY_KINDS[number]

const STATUS_DICTIONARY_KINDS: ReadonlySet<CustomerDictionaryKind> = new Set(['statuses', 'deal-statuses', 'interaction-statuses'])

/**
 * How a dictionary value reads in tables and inline editors: a quiet pill for
 * every kind, with the colour disc only on status dictionaries, where the
 * colour carries meaning.
 */
export function dictionaryValueAppearance(kind: CustomerDictionaryKind): 'pill-dot' | 'pill' {
  return STATUS_DICTIONARY_KINDS.has(kind) ? 'pill-dot' : 'pill'
}
export type CustomerDictionaryDisplayEntry = DictionaryDisplayEntry
export type CustomerDictionaryMap = DictionaryMap

export const CUSTOMER_DICTIONARIES_MANAGE_HREF = '/backend/config/customers'
export const CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE = 'customer_dictionary_organization_required'

export function getCustomerDictionarySettingsSectionId(kind: CustomerDictionaryKind) {
  return `customer-dictionary-${kind}`
}

export function getCustomerDictionaryManageHref(kind: CustomerDictionaryKind) {
  return `${CUSTOMER_DICTIONARIES_MANAGE_HREF}#${getCustomerDictionarySettingsSectionId(kind)}`
}

export function createEmptyCustomerDictionaryMaps(): Record<CustomerDictionaryKind, CustomerDictionaryMap> {
  return CUSTOMER_DICTIONARY_KINDS.reduce<Record<CustomerDictionaryKind, CustomerDictionaryMap>>(
    (acc, kind) => {
      acc[kind] = {}
      return acc
    },
    {} as Record<CustomerDictionaryKind, CustomerDictionaryMap>,
  )
}

export {
  ICON_LIBRARY,
  ICON_SUGGESTIONS,
  type IconOption,
  DictionaryValue,
  createDictionaryMap,
  normalizeDictionaryEntries,
  renderDictionaryColor,
  renderDictionaryIcon,
}

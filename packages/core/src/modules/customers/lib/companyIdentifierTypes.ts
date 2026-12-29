import { ISO_COUNTRIES } from '@open-mercato/shared/lib/location/countries'
import type { CompanyIdentifierDraft } from '../data/validators'

const additionalRegions = new Set(['AC', 'CP', 'CQ', 'DG', 'EA', 'EU', 'EZ', 'IC', 'TA', 'UN', 'XK'])
const countries = new Set(ISO_COUNTRIES.map(({ code }) => code).filter((code) => !additionalRegions.has(code)))
const euCountries = 'AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE'.split(' ')

export const COMPANY_IDENTIFIER_TYPE_PATTERN = /^[a-z][a-z0-9_]*(?:[.:-][a-z0-9_]+)*$/

export function isCompanyIdentifierCountry(code: string): boolean {
  return countries.has(code)
}

export type CompanyIdentifierType = {
  type: string
  labelKey: string
  category: CompanyIdentifierDraft['category']
  countries?: readonly string[]
  version: number
  normalize: (input: Readonly<CompanyIdentifierDraft>) => string
  validate: (normalized: Readonly<CompanyIdentifierDraft>) => boolean
}

const generic = (input: CompanyIdentifierDraft) => input.value.replace(/\s+/gu, '')
const uppercase = (input: CompanyIdentifierDraft) => generic(input).toUpperCase()
const withDashes = (input: CompanyIdentifierDraft) => uppercase(input).replace(/-/g, '')
const alphanumeric = ({ value }: CompanyIdentifierDraft) => /^[A-Z0-9]+$/.test(value)

const builtins: CompanyIdentifierType[] = [
  {
    type: 'eu_vat', labelKey: 'customers.identifiers.types.euVat', category: 'tax',
    countries: euCountries, version: 1, normalize: withDashes, validate: alphanumeric,
  },
  {
    type: 'us_ein', labelKey: 'customers.identifiers.types.usEin', category: 'tax',
    countries: ['US'], version: 1, normalize: withDashes, validate: ({ value }) => /^\d{9}$/.test(value),
  },
  {
    type: 'gb_vat', labelKey: 'customers.identifiers.types.gbVat', category: 'tax',
    countries: ['GB'], version: 1, normalize: withDashes, validate: alphanumeric,
  },
  {
    type: 'gb_crn', labelKey: 'customers.identifiers.types.gbCrn', category: 'registration',
    countries: ['GB'], version: 1, normalize: uppercase, validate: alphanumeric,
  },
  {
    type: 'de_hrb', labelKey: 'customers.identifiers.types.deHrb', category: 'registration',
    countries: ['DE'], version: 1, normalize: uppercase, validate: alphanumeric,
  },
]

const descriptors = new Map(builtins.map((descriptor) => [descriptor.type, descriptor]))

export function registerCompanyIdentifierType(descriptor: CompanyIdentifierType): () => void {
  if (
    !COMPANY_IDENTIFIER_TYPE_PATTERN.test(descriptor.type) || descriptor.type.length > 64 ||
    descriptor.type === 'generic_tax' || descriptors.has(descriptor.type) ||
    !Number.isSafeInteger(descriptor.version) || descriptor.version < 1 || descriptor.version > 2_147_483_647 ||
    !descriptor.labelKey || descriptor.labelKey.length > 180 ||
    descriptor.countries?.some((code) => !countries.has(code))
  ) throw new Error('[internal] Invalid or duplicate company identifier descriptor')
  descriptors.set(descriptor.type, descriptor)
  return () => {
    if (descriptors.get(descriptor.type) === descriptor) descriptors.delete(descriptor.type)
  }
}

export function listCompanyIdentifierTypes(): readonly CompanyIdentifierType[] {
  return Array.from(descriptors.values())
}

type NormalizedIdentifier = CompanyIdentifierDraft & { rawValue: string; normalizationVersion: number }

export function normalizeCompanyIdentifier(
  draft: CompanyIdentifierDraft,
): NormalizedIdentifier | { error: 'category' | 'country' | 'value' } {
  const { category, type, country, value: rawValue } = draft
  const input = { category, type, country, value: rawValue }
  const descriptor = descriptors.get(input.type)
  if (input.type === 'generic_tax' && input.category !== 'tax') return { error: 'category' }
  if (descriptor && descriptor.category !== input.category) return { error: 'category' }
  if (!countries.has(input.country) || (descriptor?.countries && !descriptor.countries.includes(input.country))) {
    return { error: 'country' }
  }
  const value = descriptor ? descriptor.normalize(input) : generic(input)
  if (!value || value.length > 128 || /[\s\u0000]/u.test(value) || (descriptor && !descriptor.validate({ ...input, value }))) {
    return { error: 'value' }
  }
  return { ...input, value, rawValue: input.value, normalizationVersion: descriptor?.version ?? 1 }
}

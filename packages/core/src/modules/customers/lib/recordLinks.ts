export const CUSTOMER_PERSON_PROFILE_ENTITY_ID = 'customers:customer_person_profile'
export const CUSTOMER_COMPANY_PROFILE_ENTITY_ID = 'customers:customer_company_profile'
export const CUSTOMER_DEAL_ENTITY_ID = 'customers:customer_deal'

type LabelSource = Record<string, unknown> | null | undefined

function firstPresent(source: LabelSource, keys: readonly string[]): unknown {
  if (!source) return undefined
  for (const key of keys) {
    const value = source[key]
    if (value !== null && value !== undefined) return value
  }
  return undefined
}

function toLabel(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}

export function buildCustomerHref(kind: string | null | undefined, id?: string | null): string | null {
  if (!id) return null
  const encoded = encodeURIComponent(id)
  if (kind === 'person') return `/backend/customers/people-v2/${encoded}`
  return `/backend/customers/companies-v2/${encoded}`
}

export function buildPersonHref(customerId?: string | null): string | null {
  return buildCustomerHref('person', customerId)
}

export function buildCompanyHref(customerId?: string | null): string | null {
  return buildCustomerHref('company', customerId)
}

export function buildDealHref(dealId?: string | null): string | null {
  if (!dealId) return null
  return `/backend/customers/deals/${encodeURIComponent(dealId)}`
}

export function buildDealEditHref(dealId?: string | null): string | null {
  const href = buildDealHref(dealId)
  return href ? `${href}/edit` : null
}

export function buildPersonCitationLabel(row: LabelSource): string | null {
  const firstName = firstPresent(row, ['first_name', 'firstName'])
  const lastName = firstPresent(row, ['last_name', 'lastName'])
  const nameParts = [firstName, lastName].filter(Boolean).join(' ')
  return toLabel(
    firstPresent(row, ['display_name', 'displayName']) ??
      firstPresent(row, ['preferred_name', 'preferredName']) ??
      (nameParts.length ? nameParts : undefined),
  )
}

export function buildCompanyCitationLabel(row: LabelSource): string | null {
  return toLabel(
    firstPresent(row, ['display_name', 'displayName', 'brand_name', 'legal_name', 'domain', 'brandName', 'legalName']),
  )
}

export function buildDealCitationLabel(row: LabelSource): string | null {
  const title = row?.title
  if (typeof title !== 'string') return null
  const trimmed = title.trim()
  return trimmed.length ? trimmed : null
}

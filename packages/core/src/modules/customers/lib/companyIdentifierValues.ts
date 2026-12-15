import { CrudHttpError, conflict } from '@open-mercato/shared/lib/crud/errors'
import { isEncryptedPayloadShape, looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import type { CustomerCompanyIdentifier } from '../data/entities'
import { COMPANY_TAX_ID_MAX_LENGTH, type CompanyIdentifierDraft } from '../data/validators'
import { hashCompanyIdentifier } from './companyIdentifierLookup'
import { normalizeCompanyIdentifier } from './companyIdentifierTypes'

type Identity = Pick<CustomerCompanyIdentifier, 'category' | 'type' | 'country' | 'value'>
export type IdentifierValues = Omit<CustomerCompanyIdentifier,
  'id' | 'companyEntityId' | 'tenantId' | 'organizationId' | 'createdAt' | 'updatedAt' | 'deletedAt'>

export function isIdentifierCiphertext(value: string): boolean {
  return looksLikeEncryptedPayload(value) || isEncryptedPayloadShape(value)
}

export function legacyTaxIdentifier(taxId: string, organizationId: string): IdentifierValues {
  if (isIdentifierCiphertext(taxId)) throw new Error('[internal] Cannot project an encrypted VAT ID')
  return {
    category: 'tax',
    type: 'generic_tax',
    country: null,
    value: taxId,
    rawValue: taxId,
    normalizationVersion: 1,
    isPrimary: true,
    verifiedAt: null,
    verificationSource: null,
    valueHash: hashCompanyIdentifier(taxId, organizationId),
  }
}

export function identifierConflict(translate: TranslateWithFallbackFn) {
  return conflict(translate('customers.identifiers.errors.changed'))
}

export function duplicateIdentifier(translate: TranslateWithFallbackFn) {
  const error = translate('customers.identifiers.errors.duplicate')
  return new CrudHttpError(409, { code: 'company_identifier_duplicate', error, fieldErrors: { value: error } })
}

export function sameIdentifier(left: Identity, right: Identity): boolean {
  return left.category === right.category && left.type === right.type &&
    left.country === right.country && left.value === right.value
}

export function invalidIdentifier(field: keyof CompanyIdentifierDraft, error: string) {
  return new CrudHttpError(422, { code: 'company_identifier_invalid', error, fieldErrors: { [field]: error } })
}

export function identifierValues(
  draft: CompanyIdentifierDraft,
  organizationId: string,
  translate: TranslateWithFallbackFn,
  options: { hasPrimary?: boolean; editingPrimary?: boolean } = {},
): IdentifierValues {
  const normalized = normalizeCompanyIdentifier(draft)
  if ('error' in normalized) {
    throw invalidIdentifier(normalized.error, translate(`customers.identifiers.errors.${normalized.error}`))
  }
  if (isIdentifierCiphertext(normalized.rawValue) || isIdentifierCiphertext(normalized.value)) {
    throw invalidIdentifier('value', translate('customers.identifiers.errors.value'))
  }
  const eligible = normalized.value.length <= COMPANY_TAX_ID_MAX_LENGTH
  if (options.editingPrimary && normalized.category === 'tax' && !eligible) {
    throw invalidIdentifier('value', translate('customers.identifiers.errors.primaryLength'))
  }
  return {
    category: normalized.category,
    type: normalized.type,
    country: normalized.country,
    value: normalized.value,
    rawValue: normalized.rawValue,
    normalizationVersion: normalized.normalizationVersion,
    valueHash: hashCompanyIdentifier(normalized.value, organizationId),
    isPrimary: normalized.category === 'tax' && !options.hasPrimary && eligible,
    verifiedAt: null,
    verificationSource: null,
  }
}

export function initialCompanyIdentifiers(
  taxId: string | null | undefined,
  drafts: CompanyIdentifierDraft[] | undefined,
  organizationId: string,
  translate: TranslateWithFallbackFn,
): IdentifierValues[] {
  const entries = taxId ? [legacyTaxIdentifier(taxId, organizationId)] : []
  for (const draft of drafts ?? []) {
    const next = identifierValues(draft, organizationId, translate, { hasPrimary: entries.some((entry) => entry.isPrimary) })
    if (entries.some((entry) => sameIdentifier(entry, next))) throw duplicateIdentifier(translate)
    entries.push(next)
  }
  return entries
}

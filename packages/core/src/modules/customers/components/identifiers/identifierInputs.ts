import { z } from 'zod'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { createCrudFormError, normalizeCrudServerError } from '@open-mercato/ui/backend/utils/serverErrors'
import { COMPANY_TAX_ID_MAX_LENGTH, companyIdentifierDraftSchema, type CompanyIdentifierDraft } from '../../data/validators'
import { normalizeCompanyIdentifier } from '../../lib/companyIdentifierTypes'

export type IdentifierEditOptions = { legacy?: boolean; isPrimary?: boolean }

export function emptyIdentifier(): CompanyIdentifierDraft {
  return { category: 'tax', type: '', country: '', value: '' }
}

export const editorInputSchema = companyIdentifierDraftSchema.extend({
  type: z.string(),
  country: z.string(),
  value: z.string(),
})

const legacySchema = editorInputSchema.extend({
  category: z.literal('tax'),
  type: z.literal('generic_tax'),
  country: z.literal(''),
})

type IdentifierCheck =
  | { draft: CompanyIdentifierDraft; normalized: string }
  | { error: keyof CompanyIdentifierDraft; key: string }

export function checkIdentifier(value: unknown, options?: IdentifierEditOptions): IdentifierCheck {
  const legacy = options?.legacy && legacySchema.safeParse(value)
  if (legacy && legacy.success) {
    if (!companyIdentifierDraftSchema.shape.value.safeParse(legacy.data.value).success) {
      return { error: 'value', key: 'customers.identifiers.errors.value' }
    }
    const normalized = legacy.data.value.trim()
    return normalized.length <= COMPANY_TAX_ID_MAX_LENGTH
      ? { draft: legacy.data, normalized }
      : { error: 'value', key: 'customers.identifiers.errors.primaryLength' }
  }
  const parsed = companyIdentifierDraftSchema.safeParse(value)
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0]
    if (field === 'value' || field === 'category' || field === 'country') {
      return { error: field, key: `customers.identifiers.errors.${field}` }
    }
    return { error: 'type', key: 'customers.identifiers.editor.typeError' }
  }
  const normalized = normalizeCompanyIdentifier(parsed.data)
  if ('error' in normalized) return { error: normalized.error, key: `customers.identifiers.errors.${normalized.error}` }
  if (options?.isPrimary && normalized.category === 'tax' && normalized.value.length > COMPANY_TAX_ID_MAX_LENGTH) {
    return { error: 'value', key: 'customers.identifiers.errors.primaryLength' }
  }
  return { draft: parsed.data, normalized: normalized.value }
}

export function readIdentifier(value: unknown, t: TranslateFn, options?: IdentifierEditOptions) {
  const checked = checkIdentifier(value, options)
  if ('error' in checked) {
    const message = t(checked.key)
    throw createCrudFormError(message, { identifier: message })
  }
  const { country, ...rest } = checked.draft
  return country ? checked.draft : rest
}

export function rethrowIdentifierError(error: unknown, field: 'identifier' | 'identifiers'): never {
  if (!error || typeof error !== 'object' || !('code' in error) ||
    (error.code !== 'company_identifier_duplicate' && error.code !== 'company_identifier_invalid')) throw error
  const normalized = normalizeCrudServerError(error)
  const message = Object.values(normalized.fieldErrors ?? {})[0] ?? normalized.message
  if (!message) throw error
  const status = 'status' in error && typeof error.status === 'number' ? error.status : undefined
  throw createCrudFormError(message, { [field]: message }, { status })
}

import { z } from 'zod'
import { COMPANY_DOMAIN_MAX_LENGTH, normalizeBusinessDomain } from '../lib/contact-mapping'

export const MAX_ITEMS_PER_IMPORT = 500
export const CONTACT_ID_MAX_LENGTH = 512
export const IMPORT_COMPANY_NAME_MAX_LENGTH = 200
export const IMPORT_PERSON_NAME_MAX_LENGTH = 120
export const CONTACTS_PAGE_SIZE_DEFAULT = 50
export const CONTACTS_PAGE_SIZE_MAX = 100

export const DUPLICATE_CONTACT_ID_MESSAGE = 'duplicate_contact_id'
export const INVALID_COMPANY_DOMAIN_MESSAGE = 'invalid_domain'

function trimmedText(max: number) {
  return z.string().trim().min(1).max(max)
}

/** The reviewed business domain of a "create company" decision, normalized like the review page's suggestion. */
export const contactImportCompanyDomainSchema = trimmedText(COMPANY_DOMAIN_MAX_LENGTH).transform((value, ctx) => {
  const normalized = normalizeBusinessDomain(value)
  if (normalized) return normalized
  ctx.addIssue({ code: 'custom', message: INVALID_COMPANY_DOMAIN_MESSAGE })
  return z.NEVER
})

export const contactImportCompanyDecisionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('link'), companyEntityId: z.guid() }).strict(),
  z
    .object({
      action: z.literal('create'),
      name: trimmedText(IMPORT_COMPANY_NAME_MAX_LENGTH),
      domain: contactImportCompanyDomainSchema,
    })
    .strict(),
  z.object({ action: z.literal('none') }).strict(),
])

export const contactImportNameOverrideSchema = z
  .object({
    firstName: trimmedText(IMPORT_PERSON_NAME_MAX_LENGTH),
    lastName: trimmedText(IMPORT_PERSON_NAME_MAX_LENGTH),
  })
  .strict()

export const contactImportItemSchema = z
  .object({
    contactId: z.string().min(1).max(CONTACT_ID_MAX_LENGTH).refine((value) => !/^\.+$/.test(value)),
    company: contactImportCompanyDecisionSchema,
    nameOverride: contactImportNameOverrideSchema.optional(),
    confirmNoDuplicate: z.boolean().optional(),
  })
  .strict()

function rejectDuplicateContactIds(items: Array<{ contactId: string }>, ctx: z.RefinementCtx): void {
  const seen = new Set<string>()
  items.forEach((item, index) => {
    if (seen.has(item.contactId)) {
      ctx.addIssue({ code: 'custom', path: [index, 'contactId'], message: DUPLICATE_CONTACT_ID_MESSAGE })
      return
    }
    seen.add(item.contactId)
  })
}

/** The persisted `request_items` array; the worker re-validates the decrypted value with it. */
export const contactImportItemsSchema = z
  .array(contactImportItemSchema)
  .min(1)
  .max(MAX_ITEMS_PER_IMPORT)
  .superRefine(rejectDuplicateContactIds)

export const contactImportRequestSchema = z.object({ items: contactImportItemsSchema }).strict()

export const contactsListQuerySchema = z
  .object({
    cursor: z.string().min(1).max(1024).optional(),
    pageSize: z.coerce.number().int().min(1).max(CONTACTS_PAGE_SIZE_MAX).default(CONTACTS_PAGE_SIZE_DEFAULT),
  })
  .strict()

export const contactsStatusQuerySchema = z
  .object({
    summary: z.enum(['0', '1']).optional(),
  })
  .strict()

export type ContactImportCompanyDecision = z.infer<typeof contactImportCompanyDecisionSchema>
export type ContactImportItem = z.infer<typeof contactImportItemSchema>
export type ContactImportRequest = z.infer<typeof contactImportRequestSchema>
export type ContactsListQuery = z.infer<typeof contactsListQuerySchema>
export type ContactsStatusQuery = z.infer<typeof contactsStatusQuerySchema>

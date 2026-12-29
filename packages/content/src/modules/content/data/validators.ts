import { z } from 'zod'

export const LEGAL_DOCUMENT_BUILT_IN_KINDS = ['terms', 'privacy'] as const
export type BuiltInLegalDocumentKind = (typeof LEGAL_DOCUMENT_BUILT_IN_KINDS)[number]

export const legalDocumentKindSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(64)
  .refine((value) => /^[a-z0-9][a-z0-9_-]*$/.test(value), {
    params: { i18nKey: 'content.legalDocuments.errors.invalidKind' },
  })

export const legalDocumentLocaleKeySchema = z
  .string()
  .trim()
  .min(2)
  .max(16)
  .refine((value) => /^[a-z]{2}(?:-[A-Za-z0-9]{2,8})?$/.test(value), {
    params: { i18nKey: 'content.legalDocuments.errors.invalidLocale' },
  })

export const legalDocumentLocaleEntrySchema = z.object({
  title: z.string().trim().min(1).max(300),
  markdown: z.string().max(500_000),
})

export const legalDocumentLocalesSchema = z
  .record(z.string().trim(), legalDocumentLocaleEntrySchema)
  .superRefine((locales, context) => {
    for (const locale of Object.keys(locales)) {
      if (!legalDocumentLocaleKeySchema.safeParse(locale).success) {
        context.addIssue({
          code: 'custom',
          path: [locale],
          params: { i18nKey: 'content.legalDocuments.errors.invalidLocale' },
        })
      }
    }
  })

export const legalDocumentCreateSchema = z.object({
  kind: legalDocumentKindSchema,
  locales: legalDocumentLocalesSchema.optional(),
  effectiveAt: z.coerce.date().nullable().optional(),
  sourceDocumentId: z.string().uuid().optional(),
  scope: z.enum(['tenant', 'instance']).optional(),
})

export type LegalDocumentCreateInput = z.infer<typeof legalDocumentCreateSchema>

export const legalDocumentUpdateSchema = z.object({
  id: z.string().uuid(),
  locales: legalDocumentLocalesSchema.optional(),
  effectiveAt: z.coerce.date().nullable().optional(),
  scope: z.enum(['tenant', 'instance']).optional(),
})

export type LegalDocumentUpdateInput = z.infer<typeof legalDocumentUpdateSchema>

export const legalDocumentPublishSchema = z.object({
  effectiveAt: z.string().datetime({ offset: true }).optional().or(z.literal('')).transform((v) => (v ? v : undefined)),
  expectedUpdatedAt: z.string().optional(),
  scope: z.enum(['tenant', 'instance']).optional(),
})

export type LegalDocumentPublishInput = z.infer<typeof legalDocumentPublishSchema>

export const legalDocumentDomainCreateSchema = z.object({
  hostname: z.string().trim().min(1).max(255),
  tenantId: z.string().uuid(),
})

export type LegalDocumentDomainCreateInput = z.infer<typeof legalDocumentDomainCreateSchema>

export const legalDocumentDomainUpdateSchema = z.object({
  id: z.string().uuid(),
  hostname: z.string().trim().min(1).max(255).optional(),
  tenantId: z.string().uuid().optional(),
})

export type LegalDocumentDomainUpdateInput = z.infer<typeof legalDocumentDomainUpdateSchema>

export const publicAccessUpdateSchema = z.object({
  defaultTenantId: z.string().uuid().nullable(),
  expectedUpdatedAt: z.string().nullable().optional(),
})

export type PublicAccessUpdateInput = z.infer<typeof publicAccessUpdateSchema>

import { z } from 'zod'

export const LEGAL_DOCUMENT_BUILT_IN_KINDS = ['terms', 'privacy'] as const
export type BuiltInLegalDocumentKind = (typeof LEGAL_DOCUMENT_BUILT_IN_KINDS)[number]

export const legalDocumentKindSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, 'Document kind must be lowercase alphanumeric with optional dashes or underscores')

export const legalDocumentLocaleKeySchema = z
  .string()
  .trim()
  .min(2)
  .max(16)
  .regex(/^[a-z]{2}(?:-[A-Za-z0-9]{2,8})?$/, 'Locale must be a valid language tag (e.g. en, pl, de, es, ko)')

export const legalDocumentLocaleEntrySchema = z.object({
  title: z.string().trim().min(1).max(300),
  markdown: z.string().max(500_000),
})

export const legalDocumentLocalesSchema = z.record(legalDocumentLocaleKeySchema, legalDocumentLocaleEntrySchema)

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

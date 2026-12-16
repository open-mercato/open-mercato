import { z } from 'zod'

export const contentErrorSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
  details: z.unknown().optional(),
})

export const contentOkSchema = z.object({
  ok: z.boolean(),
})

export const legalDocumentLocaleContentSchema = z.object({
  title: z.string(),
  markdown: z.string(),
})

export const legalDocumentItemSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().uuid().nullable(),
  organizationId: z.string().uuid().nullable(),
  kind: z.string(),
  version: z.number().int(),
  status: z.enum(['draft', 'published']),
  contentHash: z.string().nullable(),
  effectiveAt: z.string().nullable(),
  publishedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  locales: z.record(z.string(), legalDocumentLocaleContentSchema).optional(),
  publishedLocales: z.record(z.string(), legalDocumentLocaleContentSchema).nullable().optional(),
})

export const legalDocumentListResponseSchema = z.object({
  items: z.array(legalDocumentItemSchema),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  totalPages: z.number().int(),
  isInstanceScope: z.boolean().optional(),
  canManagePublicAccess: z.boolean().optional(),
})

export const legalDocumentDomainItemSchema = z.object({
  id: z.string().uuid(),
  hostname: z.string(),
  tenantId: z.string().uuid(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const legalDocumentDomainListResponseSchema = z.object({
  items: z.array(legalDocumentDomainItemSchema),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  totalPages: z.number().int(),
  canManage: z.boolean().optional(),
})

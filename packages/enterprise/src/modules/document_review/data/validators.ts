import { z } from 'zod'
import { documentRelativeAnchorSchema } from '@open-mercato/documents/modules/documents/data/validators'
import {
  DOCUMENT_REVIEW_FINDING_LIST_MAX_PAGE_SIZE,
  DOCUMENT_REVIEW_MAX_FINDINGS_PER_INGEST,
} from '../lib/limits'

const uuid = () => z.string().uuid('document_review.validation.invalidUuid')

function requiredTrimmedString(max: number, message: string) {
  return z.string().trim().min(1, { message }).max(max)
}

export const documentFindingSeveritySchema = z.enum(['blocking', 'warning', 'info'])
export const documentFindingSourceSchema = z.enum(['ai', 'import'])
export const documentFindingStatusSchema = z.enum(['open', 'applied', 'kept', 'superseded'])
export const documentFindingAnchorStatusSchema = z.enum(['located', 'unlocated'])
export const documentFindingAnchorSchema = documentRelativeAnchorSchema

export const findingItemSchema = z.object({
  severity: documentFindingSeveritySchema,
  title: z.string().trim().min(1).max(200),
  explanation: z.string().trim().min(1).max(4000),
  ruleCode: z.string().max(64).nullish(),
  sectionLabel: z.string().max(256).nullish(),
  quote: z.string().trim().min(1).max(2000),
  occurrence: z.number().int().min(1).max(50).nullable().default(1).transform((value) => value ?? 1),
  suggestedText: z.string().max(4000).nullish(),
}).strict()

export const findingIngestSchema = z.object({
  reviewId: uuid().optional(),
  playbookCode: z.string().max(64).optional(),
  supersede: z.boolean().default(true),
  source: documentFindingSourceSchema.default('ai'),
  origin: z.object({
    workflowInstanceId: z.string().max(64).optional(),
    agentRunId: z.string().max(64).optional(),
  }).default({}),
  findings: z.array(findingItemSchema).max(DOCUMENT_REVIEW_MAX_FINDINGS_PER_INGEST),
}).strict()

export const findingIngestCommandSchema = findingIngestSchema.extend({
  documentId: uuid(),
})

export const findingApplySchema = z.object({
  expectedUpdatedAt: z.string().datetime({ offset: true }),
  appliedText: z.string().max(4000),
}).strict()

export const findingKeepSchema = z.object({
  expectedUpdatedAt: z.string().datetime({ offset: true }),
  note: z.string().trim().max(2000).optional().nullable(),
}).strict()

export const findingReopenSchema = z.object({
  expectedUpdatedAt: z.string().datetime({ offset: true }),
}).strict()

export const findingListQuerySchema = z.object({
  status: documentFindingStatusSchema.optional(),
  severity: documentFindingSeveritySchema.optional(),
  reviewId: uuid().optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).default(50)
    .transform((value) => Math.min(value, DOCUMENT_REVIEW_FINDING_LIST_MAX_PAGE_SIZE)),
})

const reviewCodeSchema = (requiredMessage: string) => z.string()
  .trim()
  .min(1, requiredMessage)
  .max(64, 'document_review.playbooks.validation.codeTooLong')
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'document_review.playbooks.validation.codeFormat')

const optionalLongText = (max: number) => z.preprocess(
  (value) => (typeof value === 'string' && value.trim().length === 0 ? null : value),
  z.string().trim().max(max).nullable().optional(),
)

const optionalExpectedUpdatedAt = z.string().datetime({ offset: true }).nullable().optional()

export const reviewPlaybookCreateSchema = z.object({
  code: reviewCodeSchema('document_review.playbooks.validation.codeRequired'),
  name: requiredTrimmedString(200, 'document_review.playbooks.validation.nameRequired'),
  description: optionalLongText(4000),
  instructions: optionalLongText(8000),
  isActive: z.boolean().optional(),
})

export const reviewPlaybookUpdateSchema = z.object({
  id: uuid(),
  code: reviewCodeSchema('document_review.playbooks.validation.codeRequired').optional(),
  name: requiredTrimmedString(200, 'document_review.playbooks.validation.nameRequired').optional(),
  description: optionalLongText(4000),
  instructions: optionalLongText(8000),
  isActive: z.boolean().optional(),
  expectedUpdatedAt: optionalExpectedUpdatedAt,
})

export const reviewRuleCreateSchema = z.object({
  playbookId: uuid(),
  code: reviewCodeSchema('document_review.playbooks.validation.ruleCodeRequired'),
  title: requiredTrimmedString(200, 'document_review.playbooks.validation.ruleTitleRequired'),
  topic: z.preprocess(
    (value) => (typeof value === 'string' && value.trim().length === 0 ? null : value),
    z.string().trim().max(120).nullable().optional(),
  ),
  position: requiredTrimmedString(4000, 'document_review.playbooks.validation.positionRequired'),
  preferredWording: optionalLongText(4000),
  severity: documentFindingSeveritySchema,
  sortOrder: z.coerce.number().int().min(0).max(100000).optional(),
  isActive: z.boolean().optional(),
})

export const reviewRuleUpdateSchema = z.object({
  id: uuid(),
  code: reviewCodeSchema('document_review.playbooks.validation.ruleCodeRequired').optional(),
  title: requiredTrimmedString(200, 'document_review.playbooks.validation.ruleTitleRequired').optional(),
  topic: z.preprocess(
    (value) => (typeof value === 'string' && value.trim().length === 0 ? null : value),
    z.string().trim().max(120).nullable().optional(),
  ),
  position: requiredTrimmedString(4000, 'document_review.playbooks.validation.positionRequired').optional(),
  preferredWording: optionalLongText(4000),
  severity: documentFindingSeveritySchema.optional(),
  sortOrder: z.coerce.number().int().min(0).max(100000).optional(),
  isActive: z.boolean().optional(),
  expectedUpdatedAt: optionalExpectedUpdatedAt,
})

export const reviewPlaybookReferenceCreateSchema = z.object({
  documentId: uuid(),
  sortOrder: z.coerce.number().int().min(0).max(100000).optional(),
}).strict()

export const reviewPlaybookReferenceDeleteSchema = z.object({
  documentId: uuid(),
}).strict()

export type ReviewPlaybookCreateInput = z.infer<typeof reviewPlaybookCreateSchema>
export type ReviewPlaybookUpdateInput = z.infer<typeof reviewPlaybookUpdateSchema>
export type ReviewRuleCreateInput = z.infer<typeof reviewRuleCreateSchema>
export type ReviewRuleUpdateInput = z.infer<typeof reviewRuleUpdateSchema>
export type ReviewPlaybookReferenceCreateInput = z.infer<typeof reviewPlaybookReferenceCreateSchema>

export type DocumentFindingSeverityInput = z.infer<typeof documentFindingSeveritySchema>
export type FindingItemInput = z.infer<typeof findingItemSchema>
export type FindingIngestInput = z.infer<typeof findingIngestSchema>
export type FindingIngestCommandSchemaInput = z.infer<typeof findingIngestCommandSchema>
export type FindingApplyInput = z.infer<typeof findingApplySchema>
export type FindingKeepInput = z.infer<typeof findingKeepSchema>
export type FindingReopenInput = z.infer<typeof findingReopenSchema>
export type FindingListQuery = z.infer<typeof findingListQuerySchema>

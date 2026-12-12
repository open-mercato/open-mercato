import { z } from 'zod'
import { zodToJsonSchema, type OpenApiResponseDoc } from '@open-mercato/shared/lib/openapi'
import { OPTIMISTIC_LOCK_CONFLICT_CODE } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { ENCRYPTION_UNAVAILABLE_CODE } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { contactPointKindSchema as kind } from '../../data/validators'
import {
  CONTACT_POINT_DUPLICATE_CODE, CONTACT_POINT_LIMIT_CODE, CONTACT_POINT_PRIMARY_INVARIANT_CODE,
  CONTACT_POINT_RECONCILIATION_REQUIRED_CODE, CONTACT_POINT_TARGET_MISMATCH_CODE, CONTACT_POINT_UNREADABLE_CODE,
} from './constants'

const timestamp = z.string().datetime()
const typeEntrySchema = z.object({ label: z.string(), icon: z.string().nullable(), color: z.string().nullable() }).strict()

export const contactPointItemSchema = z.object({
  id: z.string().uuid(),
  entityId: z.string().uuid(),
  kind,
  type: z.string().nullable(),
  typeEntry: typeEntrySchema.nullable(),
  value: z.string(),
  normalizedValue: z.string().nullable(),
  normalizationState: z.enum(['valid', 'legacy_unparsed']),
  isPrimary: z.boolean(),
  deliveryStatus: z.enum(['unknown', 'deliverable', 'bounced', 'invalid']),
  deliveryStatusAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
  deletedAt: timestamp.nullable(),
}).strict()

export const changedPointSchema = contactPointItemSchema.extend({ change: z.enum(['created', 'updated', 'deleted']) }).strict()
export const primaryEntrySchema = z.union([
  contactPointItemSchema.extend({ pending: z.literal(false) }).strict(),
  z.object({ id: z.null(), kind, value: z.string(), pending: z.literal(true) }).strict(),
])

const state = z.enum(['reconciled', 'required'])
const reconciliation = z.object({ email: state, phone: state }).strict()
const pagination = {
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  pageSize: z.number().int().min(1).max(100),
}
export const contactPointListResponseSchema = z.object({
  ...pagination,
  items: z.array(contactPointItemSchema),
  totalPages: z.number().int().nonnegative(),
  entityUpdatedAt: timestamp,
  primaries: z.object({ email: primaryEntrySchema.nullable(), phone: primaryEntrySchema.nullable() }).strict(),
  reconciliation,
}).strict()

const mutationResult = {
  entityUpdatedAt: timestamp,
  projectionChanged: z.array(kind),
  changedPoints: z.array(changedPointSchema),
}
export const contactPointCreateResponseSchema = z.object({ ...mutationResult, item: contactPointItemSchema }).strict()
export const contactPointUpdateResponseSchema = contactPointCreateResponseSchema
export const contactPointDeleteResponseSchema = z.object({
  ...mutationResult, id: z.string().uuid(), deletedAt: timestamp, updatedAt: timestamp,
}).strict()

export const contactPointReconcileResponseSchema = z.object({
  changedPoints: z.array(changedPointSchema),
  entityUpdatedAt: timestamp,
  previousEntityUpdatedAt: timestamp,
  projection: z.object({ email: z.string().nullable(), phone: z.string().nullable() }).strict(),
  reconciliation,
}).strict()

export const contactPointTypeOptionsResponseSchema = z.object({
  ...pagination, items: z.array(typeEntrySchema.extend({ value: z.string(), isDefault: z.boolean() })),
}).strict()

const errorSchema = z.object({ error: z.string() })
export const contactPointLimitErrorSchema = errorSchema.extend({ code: z.literal(CONTACT_POINT_LIMIT_CODE) })
export const contactPointDuplicateErrorSchema = errorSchema.extend({ code: z.literal(CONTACT_POINT_DUPLICATE_CODE) })
export const contactPointReconciliationRequiredErrorSchema = errorSchema.extend({
  code: z.literal(CONTACT_POINT_RECONCILIATION_REQUIRED_CODE), kind,
})
export const contactPointTargetMismatchErrorSchema = errorSchema.extend({ code: z.literal(CONTACT_POINT_TARGET_MISMATCH_CODE) })
export const contactPointUnreadableErrorSchema = errorSchema.extend({ code: z.literal(CONTACT_POINT_UNREADABLE_CODE) })
export const contactPointPrimaryInvariantErrorSchema = errorSchema.extend({ code: z.literal(CONTACT_POINT_PRIMARY_INVARIANT_CODE) })

const optimisticLock = errorSchema.extend({
  code: z.literal(OPTIMISTIC_LOCK_CONFLICT_CODE), currentUpdatedAt: z.string(), expectedUpdatedAt: z.string(),
})
const recordLockConflict = errorSchema.extend({ code: z.literal('record_lock_conflict') }).passthrough()
export const contactPointReadErrors = [
  { status: 400, description: 'Invalid input', schema: errorSchema.extend({ details: z.array(z.unknown()) }) },
  { status: 401, description: 'Authentication required', schema: errorSchema },
  { status: 403, description: 'Missing contact permissions', schema: errorSchema },
  { status: 404, description: 'Record unavailable in the request scope', schema: errorSchema },
  { status: 500, description: 'Unreadable contact point', schema: contactPointUnreadableErrorSchema },
  { status: 503, description: 'Encryption key unavailable', schema: errorSchema.extend({ code: z.literal(ENCRYPTION_UNAVAILABLE_CODE) }) },
] satisfies OpenApiResponseDoc[]

const guardRejection = z.record(z.string(), z.unknown())

function writeErrors(reconcile: boolean): OpenApiResponseDoc[] {
  return [
    ...contactPointReadErrors.filter(({ status }) => status !== 500),
    { status: 409, description: 'Conflicting mutation', schema: reconcile
      ? z.union([contactPointTargetMismatchErrorSchema, optimisticLock, recordLockConflict, guardRejection])
      : z.union([contactPointDuplicateErrorSchema, contactPointReconciliationRequiredErrorSchema,
          contactPointTargetMismatchErrorSchema, optimisticLock, recordLockConflict, guardRejection]) },
    ...(!reconcile ? [{ status: 422, description: 'Invalid fields, contact point limit or guard rejection',
      schema: z.union([errorSchema.extend({ fieldErrors: z.record(z.string(), z.string()) }), contactPointLimitErrorSchema, errorSchema.strict(), guardRejection]) }] : []),
    { status: 423, description: 'Record locked', schema: z.union([
      errorSchema.extend({ code: z.literal('record_locked') }).passthrough(), guardRejection,
    ]) },
    { status: 500, description: 'Unreadable contact point or primary invariant violated',
      schema: z.union([contactPointUnreadableErrorSchema, contactPointPrimaryInvariantErrorSchema]) },
  ]
}

export function contactPointWriteResponses(status: number, schema: z.ZodType, undoable: boolean) {
  const success = { status, schema, description: undoable ? 'Contact point saved' : 'Contact points reconciled' }
  const errors = writeErrors(!undoable)
  const responses = Object.fromEntries([success, ...errors].map((entry) => [entry.status, {
    description: entry.description,
    content: { 'application/json': { schema: zodToJsonSchema(entry.schema) } },
    ...(entry === success && undoable && { headers: {
      'x-om-operation': { description: 'Encoded operation metadata including the undo token', schema: { type: 'string' } },
    } }),
  }]))
  return {
    responses: [success], errors, extensions: { responses: {
      ...responses, default: { description: 'Mutation guard or command interceptor rejection', content: { 'application/json': { schema: { type: 'object' } } } },
    } },
  }
}

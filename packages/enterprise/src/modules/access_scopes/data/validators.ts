import { z } from 'zod'

export const ACCESS_SCOPE_ALL = '__all__'

export const accessScopeGrantSubjectKindSchema = z.enum(['role_assignment', 'role', 'user'])
export const accessScopeGrantSourceSchema = z.enum(['manual', 'sso', 'integration'])

const featurePatternSchema = z.string().trim().min(1).max(200)
const organizationIdSchema = z.union([z.string().uuid(), z.literal(ACCESS_SCOPE_ALL)])
const dimensionCodeSchema = z.string().trim().min(1).max(100).regex(/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/)
const restrictionValueSchema = z.string().trim().min(1).max(200)

function exclusiveAllMarker(values: readonly string[] | null | undefined): boolean {
  if (!values) return true
  return !values.includes(ACCESS_SCOPE_ALL) || values.length === 1
}

const allMarkerIssue = {
  message: '"__all__" cannot be combined with other values',
  params: {
    i18nKey: 'access_scopes.errors.allMarkerExclusive',
    i18nFallback: '"All" cannot be combined with other values.',
  },
}

export const accessScopeRestrictionsSchema = z
  .record(dimensionCodeSchema, z.array(restrictionValueSchema).min(1).max(500))
  .refine(
    (restrictions) => Object.values(restrictions).every((values) => exclusiveAllMarker(values)),
    allMarkerIssue,
  )

const grantFieldsSchema = z.object({
  featurePatterns: z.array(featurePatternSchema).min(1).max(200).nullable().optional(),
  organizationIds: z
    .array(organizationIdSchema)
    .min(1)
    .max(1000)
    .nullable()
    .optional()
    .refine((values) => exclusiveAllMarker(values), allMarkerIssue),
  includeDescendants: z.boolean().optional(),
  replacesGeneral: z.boolean().optional(),
  restrictions: accessScopeRestrictionsSchema.optional(),
  note: z.string().trim().max(2000).nullable().optional(),
})

export const accessScopeGrantCreateSchema = grantFieldsSchema.extend({
  subjectKind: accessScopeGrantSubjectKindSchema,
  subjectId: z.string().uuid(),
  source: accessScopeGrantSourceSchema.optional(),
})

export const accessScopeGrantUpdateSchema = grantFieldsSchema.extend({
  id: z.string().uuid(),
})

export const accessScopeGrantListQuerySchema = z.object({
  subjectKind: accessScopeGrantSubjectKindSchema,
  subjectId: z.string().uuid(),
})

export type AccessScopeGrantCreateInput = z.infer<typeof accessScopeGrantCreateSchema>
export type AccessScopeGrantUpdateInput = z.infer<typeof accessScopeGrantUpdateSchema>
export type AccessScopeGrantListQuery = z.infer<typeof accessScopeGrantListQuerySchema>

export const accessScopePageOrganizationQuerySchema = z.object({
  path: z
    .string()
    .trim()
    .max(2000)
    .regex(/^\/backend(\/[^?#]*)?$/),
})

export const accessScopePageOrganizationResponseSchema = z.object({
  adjusted: z.boolean(),
  effectiveOrganizationId: z.string().uuid().nullable(),
  effectiveOrganizationName: z.string().nullable(),
  preferredOrganizationId: z.string().nullable(),
  preferredOrganizationName: z.string().nullable(),
  areaLabel: z.string().nullable(),
  requiredFeatures: z.array(z.string()),
})

export type AccessScopePageOrganizationQuery = z.infer<typeof accessScopePageOrganizationQuerySchema>
export type AccessScopePageOrganization = z.infer<typeof accessScopePageOrganizationResponseSchema>

export const accessScopeSubjectsQuerySchema = z
  .object({
    userId: z.string().uuid().optional(),
    roleId: z.string().uuid().optional(),
  })
  .refine((value) => Boolean(value.userId) !== Boolean(value.roleId), {
    message: 'Exactly one of userId or roleId is required',
    params: {
      i18nKey: 'access_scopes.errors.subjectQuery',
      i18nFallback: 'Choose either a user or a role.',
    },
  })

export const accessScopeSubjectItemSchema = z.object({
  kind: z.enum(['role_assignment', 'role']),
  id: z.string().uuid(),
  roleId: z.string().uuid(),
  roleName: z.string(),
  viewFeatures: z.array(z.string()),
})

export const accessScopeSubjectsResponseSchema = z.object({
  items: z.array(accessScopeSubjectItemSchema),
  hasUserAcl: z.boolean(),
})

export type AccessScopeSubjectsQuery = z.infer<typeof accessScopeSubjectsQuerySchema>
export type AccessScopeSubjectItem = z.infer<typeof accessScopeSubjectItemSchema>
export type AccessScopeSubjectsResponse = z.infer<typeof accessScopeSubjectsResponseSchema>

const optionalQueryText = z.preprocess(
  (value) => (typeof value === 'string' && value.trim().length === 0 ? undefined : value),
  z.string().trim().max(200).optional(),
)

export const accessScopeEffectiveAccessQuerySchema = z.object({
  userId: z.string().uuid(),
  feature: z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9_.:-]+$/),
  organizationId: z.preprocess(
    (value) => (typeof value === 'string' && value.trim().length === 0 ? undefined : value),
    z.string().uuid().optional(),
  ),
  entityId: optionalQueryText,
  recordId: optionalQueryText,
  field: optionalQueryText,
})

export const accessScopeEffectiveAccessGrantOriginSchema = z.enum([
  'oss_role_acl',
  'oss_user_acl',
  'role_assignment',
  'role',
  'user',
])

export const accessScopeEffectiveAccessGrantSchema = z.object({
  grantId: z.string().nullable(),
  origin: accessScopeEffectiveAccessGrantOriginSchema,
  subjectId: z.string().nullable(),
  subjectLabel: z.string().nullable(),
  featurePatterns: z.array(z.string()).nullable(),
  organizationIds: z.array(z.string()).nullable(),
  includeDescendants: z.boolean(),
  replacesGeneral: z.boolean(),
  applies: z.boolean(),
  coversOrganization: z.boolean().nullable(),
  decides: z.boolean(),
})

const notEvaluatedLayerSchema = z.object({ status: z.literal('not_evaluated') })

export const accessScopeEffectiveAccessResponseSchema = z.object({
  userId: z.string(),
  userLabel: z.string(),
  feature: z.string(),
  organizationId: z.string().nullable(),
  decision: z.enum(['allowed', 'denied']),
  complete: z.boolean(),
  notes: z.array(z.enum(['super_admin', 'oss_scope', 'api_keys_clamped'])),
  layers: z.object({
    feature: z.object({
      status: z.enum(['allowed', 'denied']),
      isSuperAdmin: z.boolean(),
    }),
    companies: z.object({
      status: z.enum(['allowed', 'denied', 'not_applicable']),
      source: z.enum(['oss', 'grants']),
      replacingApplied: z.boolean(),
      organizationIds: z.array(z.string()).nullable(),
      organizations: z.array(z.object({ id: z.string(), name: z.string() })),
      grants: z.array(accessScopeEffectiveAccessGrantSchema),
    }),
    restrictions: notEvaluatedLayerSchema,
    relationship: notEvaluatedLayerSchema,
    fields: notEvaluatedLayerSchema,
  }),
})

export type AccessScopeEffectiveAccessQuery = z.infer<typeof accessScopeEffectiveAccessQuerySchema>
export type AccessScopeEffectiveAccessGrant = z.infer<typeof accessScopeEffectiveAccessGrantSchema>
export type AccessScopeEffectiveAccessResponse = z.infer<typeof accessScopeEffectiveAccessResponseSchema>

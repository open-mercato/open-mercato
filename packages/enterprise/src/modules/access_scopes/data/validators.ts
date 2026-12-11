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

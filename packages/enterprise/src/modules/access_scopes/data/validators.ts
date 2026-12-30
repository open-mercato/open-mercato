import { z } from 'zod'
import { ACCESS_SCOPE_VISIBILITY_PRESETS, isPresetNoWider } from '../lib/visibility'
import { MAX_REPORTING_DEPTH_CAP, MAX_REPORTING_REACH_CAP } from '../lib/reportingCaps'
import {
  ACCESS_SCOPE_MASK_FIXED_TEXT_MAX,
  ACCESS_SCOPE_MASK_KEEP_LAST_MAX,
  ACCESS_SCOPE_MASK_PATTERN_MAX,
  ACCESS_SCOPE_MASK_REPLACEMENT_MAX,
  validateMaskRule,
} from '../lib/fieldMasks'

export const ACCESS_SCOPE_ALL = '__all__'

export const accessScopeGrantSubjectKindSchema = z.enum(['role_assignment', 'role', 'user'])
export const accessScopeGrantSourceSchema = z.enum(['manual', 'sso', 'integration'])

const featurePatternSchema = z.string().trim().min(1).max(200)
const organizationIdSchema = z.union([z.string().uuid(), z.literal(ACCESS_SCOPE_ALL)])
export const ACCESS_SCOPE_DIMENSION_CODE_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/
export const ACCESS_SCOPE_CUSTOM_DIMENSION_PREFIX = 'custom.'
export const ACCESS_SCOPE_RESTRICTION_VALUES_PER_DIMENSION_CAP = 1000
export const ACCESS_SCOPE_RESTRICTION_VALUES_PER_GRANT_CAP = 5000

const dimensionCodeSchema = z.string().trim().min(1).max(100).regex(ACCESS_SCOPE_DIMENSION_CODE_PATTERN)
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

export function countRestrictionValues(restrictions: Record<string, readonly string[]>): number {
  return Object.values(restrictions).reduce((total, values) => total + values.length, 0)
}

export const accessScopeRestrictionsSchema = z
  .record(
    dimensionCodeSchema,
    z.array(restrictionValueSchema).min(1),
  )
  .refine(
    (restrictions) => Object.values(restrictions).every((values) => values.length <= ACCESS_SCOPE_RESTRICTION_VALUES_PER_DIMENSION_CAP),
    {
      message: `At most ${ACCESS_SCOPE_RESTRICTION_VALUES_PER_DIMENSION_CAP} values per dimension`,
      params: {
        i18nKey: 'access_scopes.errors.restrictionDimensionCap',
        i18nFallback: `A grant can list at most ${ACCESS_SCOPE_RESTRICTION_VALUES_PER_DIMENSION_CAP} values per dimension.`,
      },
    },
  )
  .refine(
    (restrictions) => Object.values(restrictions).every((values) => exclusiveAllMarker(values)),
    allMarkerIssue,
  )
  .refine(
    (restrictions) => countRestrictionValues(restrictions) <= ACCESS_SCOPE_RESTRICTION_VALUES_PER_GRANT_CAP,
    {
      message: `At most ${ACCESS_SCOPE_RESTRICTION_VALUES_PER_GRANT_CAP} restriction values per grant`,
      params: {
        i18nKey: 'access_scopes.errors.restrictionGrantCap',
        i18nFallback: `A grant can list at most ${ACCESS_SCOPE_RESTRICTION_VALUES_PER_GRANT_CAP} restriction values in total.`,
      },
    },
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

const roleAssignmentRoleIssue = {
  message: 'roleId is required for a role assignment subject and not allowed otherwise',
  path: ['roleId'],
  params: {
    i18nKey: 'access_scopes.errors.roleAssignmentRole',
    i18nFallback: 'A role assignment grant names the user and the role.',
  },
}

function hasRoleIdOnlyForRoleAssignment(value: { subjectKind: string; roleId?: string | null }): boolean {
  return (value.subjectKind === 'role_assignment') === Boolean(value.roleId)
}

export const accessScopeGrantCreateSchema = grantFieldsSchema
  .extend({
    subjectKind: accessScopeGrantSubjectKindSchema,
    subjectId: z.string().uuid(),
    roleId: z.string().uuid().nullable().optional(),
    source: accessScopeGrantSourceSchema.optional(),
  })
  .refine(hasRoleIdOnlyForRoleAssignment, roleAssignmentRoleIssue)

export const accessScopeGrantUpdateSchema = grantFieldsSchema.extend({
  id: z.string().uuid(),
})

export const accessScopeGrantListQuerySchema = z
  .object({
    subjectKind: accessScopeGrantSubjectKindSchema,
    subjectId: z.string().uuid(),
    roleId: z.string().uuid().optional(),
  })
  .refine(hasRoleIdOnlyForRoleAssignment, roleAssignmentRoleIssue)

export type AccessScopeGrantCreateInput = z.infer<typeof accessScopeGrantCreateSchema>
export type AccessScopeGrantUpdateInput = z.infer<typeof accessScopeGrantUpdateSchema>
export type AccessScopeGrantListQuery = z.infer<typeof accessScopeGrantListQuerySchema>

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

export const accessScopeEffectiveAccessRestrictionGrantSchema = z.object({
  grantId: z.string().nullable(),
  origin: accessScopeEffectiveAccessGrantOriginSchema,
  subjectId: z.string().nullable(),
  subjectLabel: z.string().nullable(),
  values: z.array(z.string()),
})

export const accessScopeEffectiveAccessDimensionSchema = z.object({
  code: z.string(),
  label: z.string().nullable(),
  labelKey: z.string().nullable(),
  unrestricted: z.boolean(),
  values: z.array(z.string()),
  grants: z.array(accessScopeEffectiveAccessRestrictionGrantSchema),
})

export const accessScopeEffectiveAccessRestrictionsLayerSchema = z.object({
  status: z.enum(['unrestricted', 'restricted', 'not_applicable']),
  dimensions: z.array(accessScopeEffectiveAccessDimensionSchema),
})

export const ACCESS_SCOPE_RECORD_RELATIONS = ['own', 'assigned', 'team', 'subordinate'] as const

export const accessScopeRecordRelationSchema = z.enum(ACCESS_SCOPE_RECORD_RELATIONS)

export const accessScopeEffectiveAccessBroadGrantSchema = z.object({
  feature: z.string().nullable(),
  scope: z.enum(['everywhere', 'some', 'none']),
  organizationIds: z.array(z.string()),
})

export const ACCESS_SCOPE_SHARE_GRANTEE_KINDS = ['user', 'team', 'role'] as const
export const ACCESS_SCOPE_SHARE_ACCESS_LEVELS = ['read', 'edit'] as const

export const accessScopeEffectiveAccessShareSchema = z.object({
  shareId: z.string(),
  granteeKind: z.enum(ACCESS_SCOPE_SHARE_GRANTEE_KINDS),
  granteeId: z.string(),
  granteeLabel: z.string().nullable(),
  access: z.enum(ACCESS_SCOPE_SHARE_ACCESS_LEVELS),
})

export const accessScopeEffectiveAccessRecordSharesSchema = z.object({
  items: z.array(accessScopeEffectiveAccessShareSchema),
  admitsRead: z.boolean(),
  admitsWrite: z.boolean(),
})

export const accessScopeEffectiveAccessRelationshipDetailSchema = z.object({
  status: z.enum(['not_applicable', 'open', 'restricted', 'bypassed']),
  entityId: z.string(),
  policy: z.object({
    readPreset: z.enum(ACCESS_SCOPE_VISIBILITY_PRESETS),
    writePreset: z.enum(ACCESS_SCOPE_VISIBILITY_PRESETS),
    configured: z.boolean(),
  }).nullable(),
  sources: z.object({
    owner: z.boolean(),
    assignee: z.boolean(),
    team: z.boolean(),
    hierarchy: z.boolean(),
    assignments: z.boolean(),
    sharing: z.boolean().optional(),
  }).nullable(),
  broadGrant: z.object({
    read: accessScopeEffectiveAccessBroadGrantSchema,
    write: accessScopeEffectiveAccessBroadGrantSchema,
  }).nullable(),
  reach: z.object({
    team: z.number().int().nullable(),
    subordinates: z.number().int().nullable(),
    subordinatesTotal: z.number().int().nullable(),
    depthCap: z.number().int(),
    reachCap: z.number().int(),
    overReachCap: z.boolean(),
  }).nullable(),
  record: z.object({
    recordId: z.string(),
    found: z.boolean(),
    organizationId: z.string().nullable(),
    relation: z.union([accessScopeRecordRelationSchema, z.literal('none')]).nullable(),
    matches: z.array(accessScopeRecordRelationSchema),
    read: z.boolean().nullable(),
    write: z.boolean().nullable(),
    shares: accessScopeEffectiveAccessRecordSharesSchema.nullable().optional(),
  }).nullable(),
})

export const accessScopeEffectiveAccessRelationshipLayerSchema = z.union([
  notEvaluatedLayerSchema,
  accessScopeEffectiveAccessRelationshipDetailSchema,
])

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
    restrictions: accessScopeEffectiveAccessRestrictionsLayerSchema,
    relationship: accessScopeEffectiveAccessRelationshipLayerSchema,
    fields: z.lazy(() => z.union([notEvaluatedLayerSchema, accessScopeEffectiveAccessFieldsLayerSchema])),
  }),
})

export type AccessScopeEffectiveAccessQuery = z.infer<typeof accessScopeEffectiveAccessQuerySchema>
export type AccessScopeEffectiveAccessGrant = z.infer<typeof accessScopeEffectiveAccessGrantSchema>
export type AccessScopeEffectiveAccessDimension = z.infer<typeof accessScopeEffectiveAccessDimensionSchema>
export type AccessScopeEffectiveAccessRestrictionsLayer = z.infer<typeof accessScopeEffectiveAccessRestrictionsLayerSchema>
export type AccessScopeEffectiveAccessResponse = z.infer<typeof accessScopeEffectiveAccessResponseSchema>
export type AccessScopeRecordRelation = z.infer<typeof accessScopeRecordRelationSchema>
export type AccessScopeEffectiveAccessBroadGrant = z.infer<typeof accessScopeEffectiveAccessBroadGrantSchema>
export type AccessScopeEffectiveAccessRelationshipDetail = z.infer<typeof accessScopeEffectiveAccessRelationshipDetailSchema>
export type AccessScopeEffectiveAccessRelationshipLayer = z.infer<typeof accessScopeEffectiveAccessRelationshipLayerSchema>
export type AccessScopeEffectiveAccessShare = z.infer<typeof accessScopeEffectiveAccessShareSchema>
export type AccessScopeEffectiveAccessRecordShares = z.infer<typeof accessScopeEffectiveAccessRecordSharesSchema>

export const accessScopeCustomDimensionValueSourceSchema = z.enum(['dictionary', 'text'])

export const accessScopeCustomDimensionCodeSchema = z
  .string()
  .trim()
  .min(ACCESS_SCOPE_CUSTOM_DIMENSION_PREFIX.length + 1)
  .max(100)
  .regex(ACCESS_SCOPE_DIMENSION_CODE_PATTERN)
  .refine((code) => code.startsWith(ACCESS_SCOPE_CUSTOM_DIMENSION_PREFIX), {
    message: `Custom dimension codes must start with "${ACCESS_SCOPE_CUSTOM_DIMENSION_PREFIX}"`,
    params: {
      i18nKey: 'access_scopes.errors.customDimensionPrefix',
      i18nFallback: 'Custom dimension codes must start with "custom.".',
    },
  })

const dictionaryRequiredIssue = {
  message: 'A dictionary dimension needs a dictionaryId; a text dimension must not have one',
  path: ['dictionaryId'],
  params: {
    i18nKey: 'access_scopes.errors.dimensionDictionary',
    i18nFallback: 'Choose a dictionary for a dictionary dimension, and none for a text dimension.',
  },
}

function dictionaryMatchesSource(value: { valueSource?: string; dictionaryId?: string | null }): boolean {
  if (value.valueSource === undefined) return true
  return value.valueSource === 'dictionary' ? Boolean(value.dictionaryId) : !value.dictionaryId
}

export const accessScopeDimensionCreateSchema = z
  .object({
    code: accessScopeCustomDimensionCodeSchema,
    label: z.string().trim().min(1).max(200),
    valueSource: accessScopeCustomDimensionValueSourceSchema,
    dictionaryId: z.string().uuid().nullable().optional(),
    multiValue: z.boolean().optional(),
  })
  .refine(dictionaryMatchesSource, dictionaryRequiredIssue)

export const accessScopeDimensionUpdateSchema = z
  .object({
    id: z.string().uuid(),
    label: z.string().trim().min(1).max(200).optional(),
    valueSource: accessScopeCustomDimensionValueSourceSchema.optional(),
    dictionaryId: z.string().uuid().nullable().optional(),
    multiValue: z.boolean().optional(),
  })
  .refine(dictionaryMatchesSource, dictionaryRequiredIssue)

export const accessScopeDimensionValuesQuerySchema = z.object({
  q: optionalQueryText,
  features: z.preprocess(
    (value) => (typeof value === 'string' ? value.split(',').map((entry) => entry.trim()).filter(Boolean) : value),
    z.array(z.string().min(1).max(200).regex(/^[A-Za-z0-9_.:*-]+$/)).max(50).optional(),
  ),
  limit: z.coerce.number().int().min(1).max(100).optional(),
})

export const accessScopeDimensionItemSchema = z.object({
  code: z.string(),
  origin: z.enum(['declared', 'custom']),
  readOnly: z.boolean(),
  id: z.string().uuid().nullable(),
  moduleId: z.string().nullable(),
  label: z.string().nullable(),
  labelKey: z.string().nullable(),
  valueSource: z.enum(['entity', 'static', 'dictionary', 'text']),
  dictionaryId: z.string().uuid().nullable(),
  multiValue: z.boolean(),
  updatedAt: z.string().nullable(),
})

export const accessScopeDimensionValuesResponseSchema = z.object({
  items: z.array(z.object({ value: z.string(), label: z.string() })),
  unrestricted: z.boolean(),
  freeText: z.boolean(),
})

export type AccessScopeDimensionCreateInput = z.infer<typeof accessScopeDimensionCreateSchema>
export type AccessScopeDimensionUpdateInput = z.infer<typeof accessScopeDimensionUpdateSchema>
export type AccessScopeDimensionValuesQuery = z.infer<typeof accessScopeDimensionValuesQuerySchema>
export type AccessScopeDimensionItem = z.infer<typeof accessScopeDimensionItemSchema>
export type AccessScopeDimensionValuesResponse = z.infer<typeof accessScopeDimensionValuesResponseSchema>

export const accessScopeVisibilityPresetSchema = z.enum(ACCESS_SCOPE_VISIBILITY_PRESETS)

const visibilityEntityIdSchema = z.string().trim().min(3).max(200).regex(/^[a-z0-9_]+:[a-z0-9_]+$/)

export const accessScopeVisibilityPolicyUpdateSchema = z
  .object({
    entityId: visibilityEntityIdSchema,
    readPreset: accessScopeVisibilityPresetSchema,
    writePreset: accessScopeVisibilityPresetSchema.nullable().optional(),
    updatedAt: z.string().trim().min(1).max(64).nullable().optional(),
  })
  .refine(
    (input) => !input.writePreset || isPresetNoWider(input.writePreset, input.readPreset),
    {
      message: 'The write rule cannot be wider than the read rule',
      path: ['writePreset'],
      params: {
        i18nKey: 'access_scopes.errors.visibilityWriteWider',
        i18nFallback: 'The write rule cannot be wider than the read rule.',
      },
    },
  )

export const accessScopeVisibilityPolicyListQuerySchema = z.object({
  entityId: visibilityEntityIdSchema.optional(),
})

export const accessScopeVisibilityPolicyItemSchema = z.object({
  entityId: z.string(),
  moduleId: z.string(),
  readPreset: accessScopeVisibilityPresetSchema,
  writePreset: accessScopeVisibilityPresetSchema.nullable(),
  effectiveWritePreset: accessScopeVisibilityPresetSchema,
  configured: z.boolean(),
  id: z.string().uuid().nullable(),
  updatedAt: z.string().nullable(),
  sources: z.object({
    owner: z.array(z.string()),
    assignee: z.array(z.string()),
    team: z.enum(['owner_team', 'record_team', 'assignments']).nullable(),
    hierarchy: z.boolean(),
    sharing: z.boolean(),
  }),
  broadGrant: z.object({ read: z.string().nullable(), write: z.string().nullable() }),
})

export const accessScopeVisibilityPolicyListResponseSchema = z.object({
  items: z.array(accessScopeVisibilityPolicyItemSchema),
})

export type AccessScopeVisibilityPresetValue = z.infer<typeof accessScopeVisibilityPresetSchema>
export type AccessScopeVisibilityPolicyUpdateInput = z.infer<typeof accessScopeVisibilityPolicyUpdateSchema>
export type AccessScopeVisibilityPolicyListQuery = z.infer<typeof accessScopeVisibilityPolicyListQuerySchema>
export type AccessScopeVisibilityPolicyItem = z.infer<typeof accessScopeVisibilityPolicyItemSchema>

export const accessScopeReportingLineSourceSchema = z.enum(['manual', 'sso', 'integration'])
const reportingLineApiSourceSchema = z.enum(['manual', 'integration'])
const optimisticUpdatedAtSchema = z.string().trim().min(1).max(64).nullable().optional()

export const accessScopeReportingLineSetSchema = z.object({
  userId: z.string().uuid(),
  managerUserId: z.string().uuid(),
  source: accessScopeReportingLineSourceSchema.default('manual'),
  updatedAt: optimisticUpdatedAtSchema,
})

export const accessScopeReportingLineApiSetSchema = accessScopeReportingLineSetSchema.extend({
  source: reportingLineApiSourceSchema.default('manual'),
})

export const accessScopeReportingLineClearSchema = z.object({
  userId: z.string().uuid(),
  source: accessScopeReportingLineSourceSchema.default('manual'),
  updatedAt: optimisticUpdatedAtSchema,
})

export const accessScopeReportingLineApiClearSchema = accessScopeReportingLineClearSchema.extend({
  source: reportingLineApiSourceSchema.default('manual'),
})

export const accessScopeReportingLineListQuerySchema = z.object({
  userId: z.string().uuid().optional(),
  managerUserId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
})

export const accessScopeReportingLineItemSchema = z.object({
  id: z.string().uuid(),
  userId: z.string().uuid(),
  managerUserId: z.string().uuid(),
  source: accessScopeReportingLineSourceSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const accessScopeReportingLineListResponseSchema = z.object({
  items: z.array(accessScopeReportingLineItemSchema),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  totalPages: z.number().int(),
  caps: z.object({ depth: z.number().int(), reach: z.number().int() }),
})

export type AccessScopeReportingLineSetInput = z.infer<typeof accessScopeReportingLineSetSchema>
export type AccessScopeReportingLineClearInput = z.infer<typeof accessScopeReportingLineClearSchema>
export type AccessScopeReportingLineItem = z.infer<typeof accessScopeReportingLineItemSchema>

const reportingDepthCapSchema = z.number().int().min(1).max(MAX_REPORTING_DEPTH_CAP)
const reportingReachCapSchema = z.number().int().min(1).max(MAX_REPORTING_REACH_CAP)

export const accessScopeReportingCapsUpdateSchema = z.object({
  depthCap: reportingDepthCapSchema,
  reachCap: reportingReachCapSchema,
  updatedAt: optimisticUpdatedAtSchema,
})

export const accessScopeReportingCapsResponseSchema = z.object({
  depthCap: z.number().int(),
  reachCap: z.number().int(),
  configured: z.boolean(),
  updatedAt: z.string().nullable(),
  defaults: z.object({ depthCap: z.number().int(), reachCap: z.number().int() }),
  limits: z.object({ depthCap: z.number().int(), reachCap: z.number().int() }),
})

export type AccessScopeReportingCapsUpdateInput = z.infer<typeof accessScopeReportingCapsUpdateSchema>
export type AccessScopeReportingCapsResponse = z.infer<typeof accessScopeReportingCapsResponseSchema>

export const accessScopeRecordAssignmentRelationSchema = z.enum(['owner', 'assignee'])
const assignmentEntityIdSchema = z.string().trim().min(3).max(200).regex(/^[a-z0-9_]+:[a-z0-9_]+$/)

export const accessScopeRecordAssignmentCreateSchema = z.object({
  entityId: assignmentEntityIdSchema,
  recordId: z.string().uuid(),
  userId: z.string().uuid().nullable().optional(),
  teamId: z.string().uuid().nullable().optional(),
  relation: accessScopeRecordAssignmentRelationSchema.default('assignee'),
  keepShares: z.boolean().optional(),
}).refine((value) => Boolean(value.userId) !== Boolean(value.teamId), {
  message: 'Exactly one of userId or teamId is required',
  params: {
    i18nKey: 'access_scopes.errors.assignmentTargetRequired',
    i18nFallback: 'Choose exactly one user or team.',
  },
})

export const accessScopeRecordAssignmentDeleteSchema = z.object({
  id: z.string().uuid(),
  updatedAt: optimisticUpdatedAtSchema,
})

export const accessScopeRecordAssignmentListQuerySchema = z.object({
  entityId: assignmentEntityIdSchema.optional(),
  recordId: z.string().uuid().optional(),
  userId: z.string().uuid().optional(),
  relation: accessScopeRecordAssignmentRelationSchema.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
}).refine((value) => (value.recordId ? Boolean(value.entityId) : Boolean(value.userId)), {
  message: 'Filter by entityId and recordId, or by userId',
  params: {
    i18nKey: 'access_scopes.errors.assignmentListFilterRequired',
    i18nFallback: 'Filter by record (entity and record id) or by user.',
  },
})

export const accessScopeRecordAssignmentItemSchema = z.object({
  id: z.string().uuid(),
  entityId: z.string(),
  recordId: z.string().uuid(),
  organizationId: z.string().uuid().nullable(),
  userId: z.string().uuid().nullable(),
  teamId: z.string().uuid().nullable(),
  relation: accessScopeRecordAssignmentRelationSchema,
  assignedByUserId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const accessScopeRecordAssignmentListResponseSchema = z.object({
  items: z.array(accessScopeRecordAssignmentItemSchema),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  totalPages: z.number().int(),
})

export type AccessScopeRecordAssignmentCreateInput = z.infer<typeof accessScopeRecordAssignmentCreateSchema>
export type AccessScopeRecordAssignmentDeleteInput = z.infer<typeof accessScopeRecordAssignmentDeleteSchema>
export type AccessScopeRecordAssignmentListQuery = z.infer<typeof accessScopeRecordAssignmentListQuerySchema>
export type AccessScopeRecordAssignmentItem = z.infer<typeof accessScopeRecordAssignmentItemSchema>

export const accessScopeRecordShareGranteeKindSchema = z.enum(ACCESS_SCOPE_SHARE_GRANTEE_KINDS)
export const accessScopeRecordShareAccessSchema = z.enum(ACCESS_SCOPE_SHARE_ACCESS_LEVELS)
export const accessScopeRecordShareSourceSchema = z.enum(['manual', 'integration'])

export const accessScopeRecordShareCreateSchema = z.object({
  entityId: assignmentEntityIdSchema,
  recordId: z.string().uuid(),
  granteeKind: accessScopeRecordShareGranteeKindSchema,
  granteeId: z.string().uuid(),
  access: accessScopeRecordShareAccessSchema.default('read'),
  note: z.string().trim().max(500).nullable().optional(),
})

export const accessScopeRecordShareCommandCreateSchema = accessScopeRecordShareCreateSchema.extend({
  source: accessScopeRecordShareSourceSchema.default('manual'),
})

export const accessScopeRecordShareUpdateSchema = z.object({
  id: z.string().uuid(),
  access: accessScopeRecordShareAccessSchema,
  updatedAt: optimisticUpdatedAtSchema,
})

export const accessScopeRecordShareDeleteSchema = z.object({
  id: z.string().uuid(),
  updatedAt: optimisticUpdatedAtSchema,
})

export const accessScopeRecordShareListQuerySchema = z.object({
  entityId: assignmentEntityIdSchema.optional(),
  recordId: z.string().uuid().optional(),
  granteeKind: accessScopeRecordShareGranteeKindSchema.optional(),
  granteeId: z.string().uuid().optional(),
  sharedWithMe: z.enum(['true', 'false']).optional().transform((value) => value === 'true'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
}).refine((value) => {
  const byRecord = Boolean(value.recordId)
  const byGrantee = Boolean(value.granteeKind) || Boolean(value.granteeId)
  const filters = [byRecord, byGrantee, value.sharedWithMe].filter(Boolean).length
  if (filters !== 1) return false
  if (byRecord) return Boolean(value.entityId)
  if (byGrantee) return Boolean(value.granteeKind) && Boolean(value.granteeId)
  return true
}, {
  message: 'Filter by entityId and recordId, by granteeKind and granteeId, or by sharedWithMe',
  params: {
    i18nKey: 'access_scopes.errors.shareListFilterRequired',
    i18nFallback: 'Filter by record, by grantee, or by shares with you.',
  },
})

export const accessScopeRecordShareItemSchema = z.object({
  id: z.string().uuid(),
  entityId: z.string(),
  recordId: z.string().uuid(),
  organizationId: z.string().uuid().nullable(),
  granteeKind: accessScopeRecordShareGranteeKindSchema,
  granteeId: z.string().uuid(),
  granteeLabel: z.string().nullable().optional(),
  access: accessScopeRecordShareAccessSchema,
  sharedByUserId: z.string().nullable(),
  source: accessScopeRecordShareSourceSchema,
  note: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const accessScopeRecordShareListResponseSchema = z.object({
  items: z.array(accessScopeRecordShareItemSchema),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  totalPages: z.number().int(),
})

export const ACCESS_SCOPE_SHARE_GRANTEE_MAX_IDS = 100

export const accessScopeShareGranteeQuerySchema = z.object({
  kind: accessScopeRecordShareGranteeKindSchema,
  search: z.string().trim().max(200).optional(),
  ids: z.string().optional()
    .transform((value) => Array.from(new Set((value ?? '').split(',').map((id) => id.trim()).filter((id) => id.length > 0))))
    .pipe(z.array(z.string().uuid()).max(ACCESS_SCOPE_SHARE_GRANTEE_MAX_IDS)),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
})

export const accessScopeShareGranteeItemSchema = z.object({
  id: z.string().uuid(),
  label: z.string(),
  description: z.string().nullable(),
})

export const accessScopeShareGranteeListResponseSchema = z.object({
  items: z.array(accessScopeShareGranteeItemSchema),
})

export type AccessScopeShareGranteeQuery = z.infer<typeof accessScopeShareGranteeQuerySchema>
export type AccessScopeShareGranteeItem = z.infer<typeof accessScopeShareGranteeItemSchema>

export type AccessScopeRecordShareCreateInput = z.infer<typeof accessScopeRecordShareCreateSchema>
export type AccessScopeRecordShareCommandCreateInput = z.input<typeof accessScopeRecordShareCommandCreateSchema>
export type AccessScopeRecordShareUpdateInput = z.infer<typeof accessScopeRecordShareUpdateSchema>
export type AccessScopeRecordShareDeleteInput = z.infer<typeof accessScopeRecordShareDeleteSchema>
export type AccessScopeRecordShareListQuery = z.infer<typeof accessScopeRecordShareListQuerySchema>
export type AccessScopeRecordShareItem = z.infer<typeof accessScopeRecordShareItemSchema>

export const ACCESS_SCOPE_FIELD_NAME_PATTERN = /^(?:cf:[a-z0-9_]+|[a-z][a-z0-9_]*)$/
export const ACCESS_SCOPE_FIELD_UNLOCK_FEATURES_CAP = 20

const fieldEntityIdSchema = z.string().trim().min(3).max(200).regex(/^[a-z0-9_]+:[a-z0-9_]+$/)
const fieldNameSchema = z.string().trim().min(1).max(100).regex(ACCESS_SCOPE_FIELD_NAME_PATTERN)
const unlockFeatureSchema = z.string().trim().min(1).max(200).regex(/^[a-z0-9_:.*-]+$/)

export const accessScopeFieldAccessModeSchema = z.enum(['read_only', 'masked', 'hidden'])

export const accessScopeMaskRuleSchema = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('keep_last'), count: z.number().int().min(1).max(ACCESS_SCOPE_MASK_KEEP_LAST_MAX) }),
    z.object({ kind: z.literal('fixed'), text: z.string().max(ACCESS_SCOPE_MASK_FIXED_TEXT_MAX) }),
    z.object({
      kind: z.literal('regex'),
      pattern: z.string().min(1).max(ACCESS_SCOPE_MASK_PATTERN_MAX),
      replacement: z.string().max(ACCESS_SCOPE_MASK_REPLACEMENT_MAX),
    }),
  ])
  .superRefine((rule, context) => {
    const issue = validateMaskRule(rule)
    if (!issue) return
    context.addIssue({
      code: 'custom',
      message: 'The mask rule is invalid or unsafe',
      path: rule.kind === 'regex' ? ['pattern'] : [],
      params: {
        i18nKey: issue === 'pattern_unsafe'
          ? 'access_scopes.errors.maskPatternUnsafe'
          : 'access_scopes.errors.maskRuleInvalid',
        i18nFallback: issue === 'pattern_unsafe'
          ? 'This pattern could take too long to evaluate. Avoid nested or alternating repeats and backreferences.'
          : 'The mask rule is invalid.',
      },
    })
  })

const unlockFeatureListSchema = z
  .array(unlockFeatureSchema)
  .max(ACCESS_SCOPE_FIELD_UNLOCK_FEATURES_CAP)
  .transform((features) => Array.from(new Set(features)))

export const accessScopeFieldPolicyUpdateSchema = z
  .object({
    entityId: fieldEntityIdSchema,
    field: fieldNameSchema,
    defaultAccess: accessScopeFieldAccessModeSchema,
    maskRule: accessScopeMaskRuleSchema.nullable().optional(),
    revealFeatures: unlockFeatureListSchema.optional(),
    editFeatures: unlockFeatureListSchema.optional(),
    revealRequiresAction: z.boolean().optional(),
    updatedAt: z.string().trim().min(1).max(64).nullable().optional(),
  })
  .refine(
    (input) => input.defaultAccess === 'masked' || input.maskRule === undefined || input.maskRule === null,
    {
      message: 'Only masked fields take a mask rule',
      path: ['maskRule'],
      params: {
        i18nKey: 'access_scopes.errors.maskRuleOnlyMasked',
        i18nFallback: 'Only masked fields take a mask rule.',
      },
    },
  )

export const accessScopeFieldPolicyDeleteSchema = z.object({
  entityId: fieldEntityIdSchema,
  field: fieldNameSchema,
  updatedAt: z.string().trim().min(1).max(64).nullable().optional(),
})

export const accessScopeFieldPolicyListQuerySchema = z.object({
  entityId: fieldEntityIdSchema.optional(),
})

export const accessScopeFieldPolicyItemSchema = z.object({
  entityId: z.string(),
  moduleId: z.string(),
  field: z.string(),
  derivedFrom: z.array(z.string()).nullable(),
  sensitivity: z.enum(['internal', 'confidential', 'restricted']).nullable(),
  configured: z.boolean(),
  id: z.string().uuid().nullable(),
  defaultAccess: accessScopeFieldAccessModeSchema.nullable(),
  maskRule: accessScopeMaskRuleSchema.nullable(),
  revealFeatures: z.array(z.string()),
  editFeatures: z.array(z.string()),
  revealRequiresAction: z.boolean(),
  unlockFeatures: z.object({ reveal: z.string(), edit: z.string() }),
  updatedAt: z.string().nullable(),
})

export const accessScopeFieldPolicyListResponseSchema = z.object({
  items: z.array(accessScopeFieldPolicyItemSchema),
})

export type AccessScopeMaskRuleInput = z.infer<typeof accessScopeMaskRuleSchema>
export type AccessScopeFieldPolicyUpdateInput = z.infer<typeof accessScopeFieldPolicyUpdateSchema>
export type AccessScopeFieldPolicyDeleteInput = z.infer<typeof accessScopeFieldPolicyDeleteSchema>
export type AccessScopeFieldPolicyListQuery = z.infer<typeof accessScopeFieldPolicyListQuerySchema>
export type AccessScopeFieldPolicyItem = z.infer<typeof accessScopeFieldPolicyItemSchema>

export const ACCESS_SCOPE_FIELD_REVEAL_ERROR_CODES = {
  denied: 'ACCESS_SCOPE_FIELD_REVEAL_DENIED',
  notProtected: 'ACCESS_SCOPE_FIELD_NOT_PROTECTED',
  notRevealable: 'ACCESS_SCOPE_FIELD_NOT_REVEALABLE',
  auditUnavailable: 'ACCESS_SCOPE_FIELD_REVEAL_AUDIT_UNAVAILABLE',
} as const

export const accessScopeFieldRevealSchema = z.object({
  entityId: fieldEntityIdSchema,
  recordId: z.string().uuid(),
  field: z.string().trim().min(1).max(100).regex(/^(?:cf[:_][a-z0-9_]+|[A-Za-z][A-Za-z0-9_]*)$/),
})

export const accessScopeFieldRevealResponseSchema = z.object({
  entityId: z.string(),
  recordId: z.string(),
  field: z.string(),
  value: z.unknown(),
  revealRequiresAction: z.boolean(),
})

export const accessScopeFieldPolicyWarningSchema = z.object({
  kind: z.literal('webhook'),
  id: z.string(),
  name: z.string(),
  organizationId: z.string().nullable(),
  entityId: z.string(),
  fields: z.array(z.string()),
  events: z.array(z.string()),
})

export const accessScopeFieldPolicyWarningsResponseSchema = z.object({
  items: z.array(accessScopeFieldPolicyWarningSchema),
  sources: z.object({ webhooks: z.boolean(), notificationTemplates: z.boolean() }),
})

export const accessScopeEffectiveAccessFieldReasonSchema = z.enum([
  'policy',
  'reveal_feature',
  'edit_feature',
  'requires_action',
  'derived',
  'record_read_only',
])

export const accessScopeEffectiveAccessFieldSchema = z.object({
  field: z.string(),
  level: z.enum(['editable', 'read_only', 'masked', 'hidden']),
  reason: accessScopeEffectiveAccessFieldReasonSchema,
  defaultAccess: accessScopeFieldAccessModeSchema.nullable(),
  derivedFrom: z.array(z.string()).nullable(),
  policyFields: z.array(z.string()),
  revealRequiresAction: z.boolean(),
  reveal: z.object({ organizationIds: z.array(z.string()).nullable() }),
  edit: z.object({ organizationIds: z.array(z.string()).nullable() }),
})

export const accessScopeEffectiveAccessFieldsLayerSchema = z.object({
  status: z.enum(['not_applicable', 'open', 'restricted', 'unrestricted']),
  entityId: z.string(),
  organizationId: z.string().nullable(),
  recordFound: z.boolean().nullable(),
  items: z.array(accessScopeEffectiveAccessFieldSchema),
})

export type AccessScopeFieldRevealInput = z.infer<typeof accessScopeFieldRevealSchema>
export type AccessScopeFieldRevealResponse = z.infer<typeof accessScopeFieldRevealResponseSchema>
export type AccessScopeFieldPolicyWarning = z.infer<typeof accessScopeFieldPolicyWarningSchema>
export type AccessScopeFieldPolicyWarningsResponse = z.infer<typeof accessScopeFieldPolicyWarningsResponseSchema>
export type AccessScopeEffectiveAccessField = z.infer<typeof accessScopeEffectiveAccessFieldSchema>
export type AccessScopeEffectiveAccessFieldsLayer = z.infer<typeof accessScopeEffectiveAccessFieldsLayerSchema>

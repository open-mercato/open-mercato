import { z } from 'zod'
import {
  CUSTOM_ENTITY_OWNER_SUBJECT_KINDS,
  CUSTOM_ENTITY_PRIVACY_CLASSIFICATIONS,
  CUSTOM_ENTITY_PRIVACY_ERASE_MODES,
  type CustomEntityPrivacyPolicy,
} from '../entities'
import { CUSTOM_FIELD_KINDS } from './kinds'
import { validationRulesArraySchema } from './validation'

export const entityIdRegex = /^[a-z0-9_]+:[a-z0-9_]+$/
export const fieldsetCodeRegex = /^[a-z0-9_\-]+$/
export const customFieldKeyRegex = /^[a-z0-9_]+$/

const fieldKeyListSchema = z
  .array(z.string().min(1).max(100).regex(customFieldKeyRegex, 'snake_case only'))
  .max(200)
  .transform((keys) => Array.from(new Set(keys)))

export const customEntityPrivacyClassificationSchema = z.enum(CUSTOM_ENTITY_PRIVACY_CLASSIFICATIONS)
export const customEntityOwnerSubjectKindSchema = z.enum(CUSTOM_ENTITY_OWNER_SUBJECT_KINDS)
export const customEntityPrivacyEraseModeSchema = z.enum(CUSTOM_ENTITY_PRIVACY_ERASE_MODES)

export const customEntityPrivacyPolicySchema = z
  .object({
    classification: customEntityPrivacyClassificationSchema,
    reason: z.string().trim().min(1).max(500).optional().nullable(),
    ownerSubjectKind: customEntityOwnerSubjectKindSchema.optional().nullable(),
    ownerFieldKey: z
      .string()
      .min(1)
      .max(100)
      .regex(customFieldKeyRegex, 'snake_case only')
      .optional()
      .nullable(),
    eraseMode: customEntityPrivacyEraseModeSchema.optional().nullable(),
    exportFieldKeys: fieldKeyListSchema.optional(),
    retainedFieldKeys: fieldKeyListSchema.optional(),
    retentionDays: z.number().int().min(1).max(36_500).optional().nullable(),
    gdprReturnFieldKeys: fieldKeyListSchema.optional(),
  })
  .strict()
  .superRefine((policy, ctx) => {
    const hasOwnerKind = typeof policy.ownerSubjectKind === 'string' && policy.ownerSubjectKind.length > 0
    const hasOwnerField = typeof policy.ownerFieldKey === 'string' && policy.ownerFieldKey.length > 0

    if (hasOwnerKind !== hasOwnerField) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [hasOwnerKind ? 'ownerFieldKey' : 'ownerSubjectKind'],
        message: 'ownerSubjectKind and ownerFieldKey must be specified together',
      })
    }

    if (policy.classification === 'unclassified') {
      if (hasOwnerKind || hasOwnerField) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ownerSubjectKind'],
          message: 'unclassified entities cannot declare owner subject link fields',
        })
      }
      if (policy.eraseMode) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['eraseMode'],
          message: 'unclassified entities cannot declare eraseMode',
        })
      }
      if (policy.exportFieldKeys?.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['exportFieldKeys'],
          message: 'unclassified entities cannot declare exportFieldKeys',
        })
      }
      if (policy.retainedFieldKeys?.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['retainedFieldKeys'],
          message: 'unclassified entities cannot declare retainedFieldKeys',
        })
      }
      if (policy.retentionDays != null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['retentionDays'],
          message: 'retentionDays is only allowed for legal_retention',
        })
      }
      if (policy.gdprReturnFieldKeys?.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['gdprReturnFieldKeys'],
          message: 'unclassified entities cannot declare gdprReturnFieldKeys',
        })
      }
      return
    }

    if (policy.classification === 'no_personal_data') {
      if (hasOwnerKind || hasOwnerField) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ownerSubjectKind'],
          message: 'no_personal_data entities cannot declare owner subject link fields',
        })
      }
      if (policy.eraseMode) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['eraseMode'],
          message: 'no_personal_data entities cannot declare eraseMode',
        })
      }
      if (policy.exportFieldKeys?.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['exportFieldKeys'],
          message: 'no_personal_data entities cannot declare exportFieldKeys',
        })
      }
      if (policy.retainedFieldKeys?.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['retainedFieldKeys'],
          message: 'no_personal_data entities cannot declare retainedFieldKeys',
        })
      }
      if (policy.retentionDays != null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['retentionDays'],
          message: 'retentionDays is only allowed for legal_retention',
        })
      }
      return
    }

    if (policy.classification === 'subject_owned') {
      if (!hasOwnerKind) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ownerSubjectKind'],
          message: 'subject_owned entities require ownerSubjectKind',
        })
      }
      if (!hasOwnerField) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ownerFieldKey'],
          message: 'subject_owned entities require ownerFieldKey',
        })
      }
      if (!policy.eraseMode) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['eraseMode'],
          message: 'subject_owned entities require eraseMode ("hard_delete" or "anonymize")',
        })
      }
      if (policy.eraseMode === 'hard_delete' && policy.retainedFieldKeys && policy.retainedFieldKeys.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['retainedFieldKeys'],
          message: 'retainedFieldKeys is only valid when eraseMode is "anonymize"',
        })
      }
      if (
        policy.eraseMode === 'anonymize' &&
        hasOwnerField &&
        policy.retainedFieldKeys?.includes(policy.ownerFieldKey!)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['retainedFieldKeys'],
          message: 'retainedFieldKeys for subject_owned anonymization cannot retain ownerFieldKey',
        })
      }
      if (policy.retentionDays != null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['retentionDays'],
          message: 'retentionDays is only allowed for legal_retention',
        })
      }
      return
    }

    if (policy.classification === 'shared_or_work_product') {
      if (policy.eraseMode) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['eraseMode'],
          message: 'shared_or_work_product entities cannot declare eraseMode',
        })
      }
      if (policy.exportFieldKeys?.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['exportFieldKeys'],
          message: 'shared_or_work_product entities cannot declare sole-subject exportFieldKeys',
        })
      }
      if (policy.retainedFieldKeys?.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['retainedFieldKeys'],
          message: 'shared_or_work_product entities cannot declare retainedFieldKeys',
        })
      }
      if (policy.retentionDays != null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['retentionDays'],
          message: 'retentionDays is only allowed for legal_retention',
        })
      }
      return
    }

    if (policy.classification === 'legal_retention') {
      if (!policy.reason || policy.reason.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['reason'],
          message: 'legal_retention entities require a non-empty reason',
        })
      }
      if (policy.eraseMode) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['eraseMode'],
          message: 'legal_retention entities cannot declare eraseMode',
        })
      }
      if (!hasOwnerKind && (policy.exportFieldKeys?.length || policy.retainedFieldKeys?.length)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ownerSubjectKind'],
          message: 'exportFieldKeys and retainedFieldKeys on legal_retention require ownerSubjectKind and ownerFieldKey',
        })
      }
    }
  })

export const upsertCustomEntitySchema = z.object({
  entityId: z.string().regex(
    entityIdRegex,
    'Enter the entity id in the format: module_name:entity_id with your prefered entity and module names'
  ),
  label: z.string().min(1).max(200),
  description: z.string().max(2000).optional().nullable(),
  labelField: z.string().min(1).max(100).regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/).optional(),
  defaultEditor: z.enum(['markdown','simpleMarkdown','htmlRichText','plain']).optional(),
  showInSidebar: z.boolean().default(false),
  accessRestricted: z.boolean().default(false),
  privacyPolicy: customEntityPrivacyPolicySchema.optional().nullable(),
  isActive: z.boolean().optional(),
})

export const upsertCustomFieldDefSchema = z.object({
  entityId: z.string().regex(entityIdRegex),
  key: z.string().min(1).max(100).regex(/^[a-z0-9_]+$/, 'snake_case only'),
  kind: z.enum(CUSTOM_FIELD_KINDS),
  configJson: z
    .object({
      // optional UI/behavioral hints
      label: z.string().max(200).optional(),
      description: z.string().max(2000).optional(),
      options: z.array(z.union([z.string(), z.number()])).optional(),
      optionsUrl: z.string().url().optional(),
      multi: z.boolean().optional(),
      editor: z.string().optional(),
      input: z.string().optional(),
      filterable: z.boolean().optional(),
      formEditable: z.boolean().optional(),
      listVisible: z.boolean().optional(),
      priority: z.number().optional(),
      encrypted: z.boolean().optional(),
      privacyIdentifierKind: z.string().min(1).max(100).optional().nullable(),
      relatedEntityId: z.string().optional(),
      dictionaryId: z.string().uuid().optional(),
      dictionaryInlineCreate: z.boolean().optional(),
      // validation rules
      validation: validationRulesArraySchema.optional(),
      fieldset: z.string().regex(fieldsetCodeRegex).optional(),
      group: z
        .object({
          code: z.string().regex(fieldsetCodeRegex),
          title: z.string().max(200).optional(),
          hint: z.string().max(500).optional(),
        })
        .optional(),
    })
    .passthrough()
    .optional(),
  isActive: z.boolean().optional(),
})

export const customFieldsetGroupSchema = z.object({
  code: z.string().regex(fieldsetCodeRegex),
  title: z.string().max(200).optional(),
  hint: z.string().max(500).optional(),
})

export const customFieldsetSchema = z.object({
  code: z.string().regex(fieldsetCodeRegex),
  label: z.string().min(1).max(255),
  icon: z.string().max(100).optional(),
  description: z.string().max(2000).optional(),
  groups: z.array(customFieldsetGroupSchema).optional(),
})

export const customFieldEntityConfigSchema = z.object({
  fieldsets: z.array(customFieldsetSchema).max(20).optional(),
  singleFieldsetPerRecord: z.boolean().optional(),
})

export const encryptionFieldRuleSchema = z.object({
  field: z.string().min(1).max(200),
  hashField: z.string().min(1).max(200).optional().nullable(),
})

export const upsertEncryptionMapSchema = z.object({
  entityId: z.string().regex(entityIdRegex),
  tenantId: z.string().uuid().nullable().optional(),
  organizationId: z.string().uuid().nullable().optional(),
  fields: z.array(encryptionFieldRuleSchema).min(1),
  isActive: z.boolean().optional(),
})

export type CustomEntityPrivacyPolicyInput = z.infer<typeof customEntityPrivacyPolicySchema> & CustomEntityPrivacyPolicy
export type UpsertCustomEntityInput = z.infer<typeof upsertCustomEntitySchema>
export type UpsertCustomFieldDefInput = z.infer<typeof upsertCustomFieldDefSchema>
export type UpsertEncryptionMapInput = z.infer<typeof upsertEncryptionMapSchema>

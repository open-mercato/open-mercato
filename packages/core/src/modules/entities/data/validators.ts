// Re-export from shared for backward compatibility
// New code should import directly from @open-mercato/shared/modules/entities/validators
export {
  entityIdRegex,
  fieldsetCodeRegex,
  customFieldKeyRegex,
  customEntityPrivacyClassificationSchema,
  customEntityOwnerSubjectKindSchema,
  customEntityPrivacyEraseModeSchema,
  customEntityPrivacyPolicySchema,
  upsertCustomEntitySchema,
  upsertCustomFieldDefSchema,
  customFieldsetGroupSchema,
  customFieldsetSchema,
  customFieldEntityConfigSchema,
  encryptionFieldRuleSchema,
  upsertEncryptionMapSchema,
  type CustomEntityPrivacyPolicyInput,
  type UpsertCustomEntityInput,
  type UpsertCustomFieldDefInput,
  type UpsertEncryptionMapInput,
} from '@open-mercato/shared/modules/entities/validators'

import {
  customEntityPrivacyPolicySchema,
  upsertCustomEntitySchema,
} from '../validators'

describe('customEntityPrivacyPolicySchema', () => {
  it('accepts valid unclassified and no_personal_data policies and rejects owner/erase fields on them', () => {
    expect(customEntityPrivacyPolicySchema.safeParse({ classification: 'unclassified' }).success).toBe(true)
    expect(
      customEntityPrivacyPolicySchema.safeParse({
        classification: 'no_personal_data',
        reason: 'Reference catalog',
        gdprReturnFieldKeys: ['title', 'title', 'when'],
      }),
    ).toMatchObject({
      success: true,
      data: {
        classification: 'no_personal_data',
        reason: 'Reference catalog',
        gdprReturnFieldKeys: ['title', 'when'],
      },
    })

    expect(
      customEntityPrivacyPolicySchema.safeParse({
        classification: 'unclassified',
        gdprReturnFieldKeys: ['title'],
      }).success,
    ).toBe(false)

    expect(
      customEntityPrivacyPolicySchema.safeParse({
        classification: 'no_personal_data',
        ownerSubjectKind: 'customers:person',
        ownerFieldKey: 'person_id',
      }).success,
    ).toBe(false)

    expect(
      customEntityPrivacyPolicySchema.safeParse({
        classification: 'no_personal_data',
        exportFieldKeys: ['title'],
      }).success,
    ).toBe(false)
  })

  it('enforces single owner link, eraseMode, and retainedFieldKeys rules for subject_owned', () => {
    expect(
      customEntityPrivacyPolicySchema.safeParse({
        classification: 'subject_owned',
        ownerSubjectKind: 'customers:person',
        ownerFieldKey: 'person_id',
        eraseMode: 'hard_delete',
        exportFieldKeys: ['notes'],
      }).success,
    ).toBe(true)

    expect(
      customEntityPrivacyPolicySchema.safeParse({
        classification: 'subject_owned',
        ownerSubjectKind: 'auth:user',
        ownerFieldKey: 'owner_user_id',
        eraseMode: 'anonymize',
        exportFieldKeys: ['nickname'],
        retainedFieldKeys: ['category'],
      }).success,
    ).toBe(true)

    // Missing ownerFieldKey
    expect(
      customEntityPrivacyPolicySchema.safeParse({
        classification: 'subject_owned',
        ownerSubjectKind: 'customers:person',
        eraseMode: 'hard_delete',
      }).success,
    ).toBe(false)

    // Missing eraseMode
    expect(
      customEntityPrivacyPolicySchema.safeParse({
        classification: 'subject_owned',
        ownerSubjectKind: 'customers:person',
        ownerFieldKey: 'person_id',
      }).success,
    ).toBe(false)

    // retainedFieldKeys cannot include ownerFieldKey on subject_owned anonymization
    expect(
      customEntityPrivacyPolicySchema.safeParse({
        classification: 'subject_owned',
        ownerSubjectKind: 'customers:person',
        ownerFieldKey: 'person_id',
        eraseMode: 'anonymize',
        retainedFieldKeys: ['person_id'],
      }).success,
    ).toBe(false)

    // retainedFieldKeys forbidden on hard_delete
    expect(
      customEntityPrivacyPolicySchema.safeParse({
        classification: 'subject_owned',
        ownerSubjectKind: 'customers:person',
        ownerFieldKey: 'person_id',
        eraseMode: 'hard_delete',
        retainedFieldKeys: ['category'],
      }).success,
    ).toBe(false)
  })

  it('validates shared_or_work_product and legal_retention policies', () => {
    expect(
      customEntityPrivacyPolicySchema.safeParse({
        classification: 'shared_or_work_product',
        reason: 'Multi-party project records',
      }).success,
    ).toBe(true)

    expect(
      customEntityPrivacyPolicySchema.safeParse({
        classification: 'shared_or_work_product',
        ownerSubjectKind: 'customers:person',
        ownerFieldKey: 'primary_contact_id',
        reason: 'Shared contract workspace',
      }).success,
    ).toBe(true)

    // Export keys forbidden on shared_or_work_product
    expect(
      customEntityPrivacyPolicySchema.safeParse({
        classification: 'shared_or_work_product',
        ownerSubjectKind: 'customers:person',
        ownerFieldKey: 'primary_contact_id',
        exportFieldKeys: ['notes'],
      }).success,
    ).toBe(false)

    // legal_retention requires reason
    expect(
      customEntityPrivacyPolicySchema.safeParse({
        classification: 'legal_retention',
        ownerSubjectKind: 'customers:person',
        ownerFieldKey: 'buyer_id',
      }).success,
    ).toBe(false)

    expect(
      customEntityPrivacyPolicySchema.safeParse({
        classification: 'legal_retention',
        reason: 'Tax statutory archive Art. 17(3)(b)',
        ownerSubjectKind: 'customers:person',
        ownerFieldKey: 'buyer_id',
        retentionDays: 1825,
        exportFieldKeys: ['invoice_ref'],
        retainedFieldKeys: ['invoice_ref'],
      }).success,
    ).toBe(true)

    // Export/retained keys on legal_retention require owner link
    expect(
      customEntityPrivacyPolicySchema.safeParse({
        classification: 'legal_retention',
        reason: 'Tax statutory archive',
        retainedFieldKeys: ['invoice_ref'],
      }).success,
    ).toBe(false)
  })

  it('keeps upsertCustomEntitySchema backward-compatible when privacyPolicy is omitted', () => {
    const parsed = upsertCustomEntitySchema.safeParse({
      entityId: 'custom:equipment',
      label: 'Equipment',
    })
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.privacyPolicy).toBeUndefined()
    }
  })
})

import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { upsertCustomFieldDefSchema } from '@open-mercato/shared/modules/entities/validators'
import { CustomFieldDef, CustomFieldValue } from '../../data/entities'
import { createEntitiesPrivacyHandler, createEntitiesPrivacyService } from '../privacy'

describe('entities privacy service and identifier resolver', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const orgId = '00000000-0000-4000-8000-000000000002'
  const fakeDek = Buffer.alloc(32, 21).toString('base64')
  const encryptionService = {
    isEnabled: () => true,
    getDek: async (tid: string) => (tid === tenantId ? { key: fakeDek, fetchedAt: Date.now() } : null),
  } as any

  it('accepts privacyIdentifierKind in upsertCustomFieldDefSchema', () => {
    const parsed = upsertCustomFieldDefSchema.safeParse({
      entityId: 'customers:customer_entity',
      key: 'pesel',
      kind: 'text',
      configJson: { label: 'PESEL', encrypted: true, privacyIdentifierKind: 'national_id' },
    })
    expect(parsed.success).toBe(true)
  })

  it('resolves subjects by encrypted national_id custom field using keyset batches', async () => {
    const encryptedPesel = encryptWithAesGcm('900101-12345', fakeDek).value
    const encryptedOther = encryptWithAesGcm('800202-99999', fakeDek).value

    const defs = [
      {
        id: 'def-1',
        entityId: 'customers:customer_entity',
        key: 'pesel',
        kind: 'text',
        tenantId,
        organizationId: null,
        isActive: true,
        deletedAt: null,
        configJson: { encrypted: true, privacyIdentifierKind: 'national_id' },
        updatedAt: new Date(),
      },
    ]

    const values = [
      { id: 'v-1', entityId: 'customers:customer_entity', recordId: 'person-other', fieldKey: 'pesel', valueText: encryptedOther },
      { id: 'v-2', entityId: 'customers:customer_entity', recordId: 'person-match', fieldKey: 'pesel', valueText: encryptedPesel },
    ]

    const em = {
      find: jest.fn(async (entity: unknown, where: any, opts?: any) => {
        if (entity === CustomFieldDef) return defs
        if (entity === CustomFieldValue) {
          const filtered = where.id?.$gt ? values.filter((v) => v.id > where.id.$gt) : values
          return filtered.slice(0, opts?.limit ?? 500)
        }
        return []
      }),
      count: jest.fn(async () => 1),
    } as any

    const service = createEntitiesPrivacyService(em, encryptionService)
    const handler = createEntitiesPrivacyHandler(em, service, encryptionService, { batchSize: 1 })

    const subjects = await handler.findSubjects!(
      { tenantId, organizationId: orgId },
      { identifiers: [{ kind: 'national_id', value: '90010112345' }] },
    )

    expect(subjects).toEqual([{ kind: 'customers:person', id: 'person-match' }])
  })

  it('marks scanIncomplete and stops cleanly when time budget is exhausted', async () => {
    const defs = [
      {
        id: 'def-1',
        entityId: 'customers:customer_entity',
        key: 'pesel',
        kind: 'text',
        tenantId,
        organizationId: null,
        isActive: true,
        deletedAt: null,
        configJson: { encrypted: false, privacyIdentifierKind: 'national_id' },
        updatedAt: new Date(),
      },
    ]

    let tick = 1000
    const em = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === CustomFieldDef) return defs
        return [{ id: 'v-1', entityId: 'customers:customer_entity', recordId: 'p1', fieldKey: 'pesel', valueText: '111' }]
      }),
      count: jest.fn(async () => 0),
    } as any

    const markScanIncomplete = jest.fn()
    const service = createEntitiesPrivacyService(em, null)
    const handler = createEntitiesPrivacyHandler(em, service, null, {
      batchSize: 1,
      now: () => {
        tick += 5000
        return tick
      },
    })

    await handler.findSubjects!(
      { tenantId },
      { identifiers: [{ kind: 'national_id', value: '90010112345' }] },
      { deadlineMs: 4000, markScanIncomplete },
    )

    expect(markScanIncomplete).toHaveBeenCalledTimes(1)
  })

  it('exports decrypted and soft-deleted custom field values for a subject', async () => {
    const encryptedVal = encryptWithAesGcm('secret-id-99', fakeDek).value
    const em = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === CustomFieldDef) {
          return [
            {
              id: 'def-1',
              entityId: 'customers:customer_entity',
              key: 'pesel',
              kind: 'text',
              tenantId,
              organizationId: null,
              configJson: { encrypted: true, privacyIdentifierKind: 'national_id' },
              updatedAt: new Date(),
            },
          ]
        }
        return [
          {
            id: 'val-1',
            entityId: 'customers:customer_entity',
            recordId: 'person-1',
            fieldKey: 'pesel',
            valueText: encryptedVal,
            organizationId: orgId,
            createdAt: new Date('2026-12-01T10:00:00.000Z'),
            deletedAt: new Date('2026-12-02T10:00:00.000Z'),
          },
        ]
      }),
      count: jest.fn(async () => 1),
    } as any

    const service = createEntitiesPrivacyService(em, encryptionService)
    const handler = createEntitiesPrivacyHandler(em, service, encryptionService)

    const count = await handler.countSubject!({
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'customers:person', id: 'person-1' },
      lookup: {},
    })
    expect(count).toEqual({ sections: [{ key: 'custom_field_values', records: 1 }], files: 0 })

    const exported = await handler.exportSubject({
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'customers:person', id: 'person-1' },
      lookup: {},
    })
    expect(exported.sections[0].records[0]).toMatchObject({
      fieldKey: 'pesel',
      value: 'secret-id-99',
      deletedAt: '2026-12-02T10:00:00.000Z',
    })
  })
})

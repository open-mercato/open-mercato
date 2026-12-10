import * as findMod from '@open-mercato/shared/lib/encryption/find'
import { defaultEncryptionMaps } from '../encryption'
import { createDataExitPrivacyHandler } from '../lib/privacy'
import privacyDeclaration from '../privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findMod.findWithDecryption as jest.Mock

describe('data_exit privacy handler and encryption map', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const personId = '00000000-0000-4000-8000-000000000020'

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
  })

  it('declares encryption for data_exit:data_exit_run.subject_request and archive_password', () => {
    expect(defaultEncryptionMaps).toEqual([
      {
        entityId: 'data_exit:data_exit_run',
        fields: [{ field: 'subject_request' }, { field: 'archive_password' }],
      },
    ])
  })

  it('declares data_exit.requests privacy class with identifierKinds', () => {
    expect(privacyDeclaration.dataClasses[0].id).toBe('data_exit.requests')
    expect(privacyDeclaration.dataClasses[0].identifierKinds).toContain('user_id')
  })

  it('exports subject run metadata without leaking raw identifier values', async () => {
    findWithDecryptionMock.mockResolvedValue([
      {
        id: 'run-1',
        kind: 'subject',
        mode: 'plain',
        status: 'completed',
        organizationId: null,
        requestedByUserId: 'admin-1',
        subjectRequest: {
          subjects: [{ kind: 'customers:person', id: personId, maskedLabel: 'J*** D**' }],
          identifiers: [{ kind: 'national_id', value: '90010112345' }],
        },
        totals: { records: 5, files: 1, bytes: 1024, parts: 1 },
        createdAt: new Date('2026-12-07T10:00:00.000Z'),
        finishedAt: new Date('2026-12-07T10:01:00.000Z'),
        retentionExpiresAt: new Date('2026-12-09T10:01:00.000Z'),
      },
    ])

    const handler = createDataExitPrivacyHandler({} as any)
    const count = await handler.countSubject!({
      scope: { tenantId },
      subject: { kind: 'customers:person', id: personId },
      lookup: {},
    })
    expect(count).toEqual({ sections: [{ key: 'data_exit_runs', records: 1 }], files: 0 })

    const exported = await handler.exportSubject({
      scope: { tenantId },
      subject: { kind: 'customers:person', id: personId },
      lookup: {},
    })
    const serialized = JSON.stringify(exported)
    expect(serialized).not.toContain('90010112345')
    expect(exported.sections[0].records[0]).toMatchObject({
      id: 'run-1',
      kind: 'subject',
      identifierKinds: ['national_id'],
      subjectCount: 1,
    })
  })
})

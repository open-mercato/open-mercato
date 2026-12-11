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

  it('declares encryption for data_exit:data_exit_run sensitive fields', () => {
    expect(defaultEncryptionMaps).toEqual([
      {
        entityId: 'data_exit:data_exit_run',
        fields: [
          { field: 'subject_request' },
          { field: 'archive_password' },
          { field: 'ticket_ref' },
          { field: 'erasure_report' },
        ],
      },
    ])
  })

  it('declares data_exit.requests privacy class with dependant erase metadata', () => {
    expect(privacyDeclaration.dataClasses[0].id).toBe('data_exit.requests')
    expect(privacyDeclaration.dataClasses[0].identifierKinds).toContain('user_id')
    expect(privacyDeclaration.dataClasses[0].erasePhase).toBe('dependant')
    expect(privacyDeclaration.dataClasses[0].capabilities).toEqual(['export', 'erase'])
    expect(privacyDeclaration.dataClasses[0].supportedEraseModes).toEqual(['anonymize', 'hard_delete'])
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

  it('purges prior subject export ZIPs and scrubs identifiers while preserving erasure certificates', async () => {
    const priorExport = {
      id: 'run-export-1',
      tenantId,
      organizationId: null,
      kind: 'subject',
      status: 'completed',
      resumable: false,
      partsCount: 1,
      bytesWritten: '2048',
      archivePassword: 'secret',
      subjectKeys: [`subject:customers:person:${personId}`],
      subjectRequest: {
        subjects: [{ kind: 'customers:person', id: personId, maskedLabel: 'J*** D**' }],
        identifiers: [{ kind: 'email', value: 'jane@example.com' }],
      },
    }
    const part = { id: 'part-1', runId: 'run-export-1', seq: 1, storageKey: 'key-1', deletedAt: null as Date | null }
    findWithDecryptionMock.mockResolvedValue([priorExport])
    const removeMock = jest.fn().mockResolvedValue(undefined)
    const em = {
      find: jest.fn().mockResolvedValue([part]),
      nativeDelete: jest.fn().mockResolvedValue(1),
      flush: jest.fn().mockResolvedValue(undefined),
    }

    const handler = createDataExitPrivacyHandler(em as any, { partStorage: { remove: removeMock } })
    const dry = await handler.eraseSubject!(
      { scope: { tenantId }, subject: { kind: 'customers:person', id: personId }, lookup: {} },
      { dryRun: true, mode: 'hard_delete' },
    )
    expect(dry.deleted).toBe(1)
    expect(dry.anonymized).toBe(1)
    expect(removeMock).not.toHaveBeenCalled()

    const applied = await handler.eraseSubject!(
      { scope: { tenantId }, subject: { kind: 'customers:person', id: personId }, lookup: {} },
      { dryRun: false, mode: 'hard_delete' },
    )
    expect(applied.deleted).toBe(1)
    expect(applied.anonymized).toBe(1)
    expect(applied.pending).toBeNull()
    expect(removeMock).toHaveBeenCalledWith({ tenantId, organizationId: null }, 'key-1')
    expect(part.deletedAt).toBeInstanceOf(Date)
    expect(priorExport.status).toBe('expired')
    expect(priorExport.archivePassword).toBeNull()
    expect(priorExport.subjectRequest.identifiers).toEqual([])
    expect(priorExport.subjectRequest.subjects[0].maskedLabel).toBe('')
    expect(em.flush).toHaveBeenCalled()
  })
})

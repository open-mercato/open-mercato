import * as findMod from '@open-mercato/shared/lib/encryption/find'
import { defaultEncryptionMaps } from '../encryption'
import { createDataExitPrivacyHandler } from '../lib/privacy'
import privacyDeclaration from '../privacy'
import { DataExitPart, DataExitRun } from '../data/entities'

const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findMod.findWithDecryption as jest.Mock

describe('data_exit privacy handler and encryption map', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const personId = '00000000-0000-4000-8000-000000000020'

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
    mockReportError.mockClear()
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

  it('fences prior exports before inventory and retries a failed archive deletion', async () => {
    const priorExport = {
      id: 'run-export-1',
      tenantId,
      organizationId: null,
      kind: 'subject',
      status: 'running',
      leaseId: 'old-lease',
      resumable: true,
      checkpoint: { failedFiles: [], pendingPartUploads: ['pending-key'] },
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
    let committedFence = false
    const latePart = { ...part, id: 'part-2', seq: 2, storageKey: 'key-2' }
    let parts = [part]
    findWithDecryptionMock.mockImplementation(async (_manager, entity, _query, options) => {
      if (entity === DataExitRun) {
        if (options?.lockMode && !committedFence) parts = [...parts, latePart]
        return [priorExport]
      }
      expect(entity).toBe(DataExitPart)
      if (parts.includes(latePart)) expect(committedFence).toBe(true)
      return parts.filter((stored) => !stored.deletedAt)
    })
    const storageError = new Error('[internal] Archive storage temporarily unavailable')
    const removeMock = jest.fn(async (_scope: unknown, key: string) => {
      expect(committedFence).toBe(true)
      if (key === 'key-2' && !latePart.deletedAt) {
        removeMock.mockResolvedValue(undefined)
        throw storageError
      }
    })
    let failPending = true
    const removePending = jest.fn(async (_scope: unknown, key: string) => {
      expect(committedFence).toBe(true)
      expect(key).toBe('pending-key')
      if (failPending) {
        failPending = false
        throw storageError
      }
    })
    const tx = {
      execute: jest.fn().mockResolvedValue(undefined),
      findOneOrFail: jest.fn().mockResolvedValue(priorExport),
      findOne: jest.fn(async (_entity, query: { id: string }) =>
        parts.find((entry) => entry.id === query.id && !entry.deletedAt) ?? null,
      ),
      nativeDelete: jest.fn().mockResolvedValue(1),
      flush: jest.fn().mockResolvedValue(undefined),
    }

    const transactional = jest.fn(async (action: (manager: unknown) => Promise<unknown>) => {
      const result = await action(tx)
      if (priorExport.status === 'expired') committedFence = true
      return result
    })
    const fork: jest.Mock = jest.fn(() => ({ fork, transactional }))
    const em = { fork }
    const handler = createDataExitPrivacyHandler(em as never, {
      partStorage: { remove: removeMock, removePending },
    })
    const dry = await handler.eraseSubject!(
      { scope: { tenantId }, subject: { kind: 'customers:person', id: personId }, lookup: {} },
      { dryRun: true, mode: 'hard_delete' },
    )
    expect(dry.deleted).toBe(1)
    expect(dry.anonymized).toBe(1)
    expect(removeMock).not.toHaveBeenCalled()
    expect(em.fork).not.toHaveBeenCalled()

    const applied = await handler.eraseSubject!(
      { scope: { tenantId }, subject: { kind: 'customers:person', id: personId }, lookup: {} },
      { dryRun: false, mode: 'hard_delete' },
    )
    expect(applied.deleted).toBe(1)
    expect(applied.anonymized).toBe(1)
    expect(applied.pending).toMatchObject({ fileIds: ['part-2'], refs: [{ recordId: priorExport.id }] })
    expect(mockReportError).toHaveBeenCalledWith(storageError, {
      module: 'data_exit',
      code: 'data_exit.erasure_archive_delete_failed',
    })
    expect(removeMock).toHaveBeenCalledWith({ tenantId, organizationId: null }, 'key-1')
    expect(part.deletedAt).toBeInstanceOf(Date)
    expect(priorExport.status).toBe('expired')
    expect(priorExport.leaseId).toBeNull()
    expect(priorExport.resumable).toBe(false)
    expect(priorExport.checkpoint.pendingPartUploads).toEqual(['pending-key'])
    expect(priorExport.archivePassword).toBeNull()
    expect(priorExport.subjectRequest.identifiers).toEqual([])
    expect(priorExport.subjectRequest.subjects[0].maskedLabel).toBe('')
    expect(tx.flush).toHaveBeenCalled()

    const retried = await handler.eraseSubject!(
      { scope: { tenantId }, subject: { kind: 'customers:person', id: personId }, lookup: {} },
      { dryRun: false, mode: 'hard_delete', previousPending: applied.pending },
    )
    expect(retried.deleted).toBe(1)
    expect(retried.pending).toBeNull()
    expect(latePart.deletedAt).toBeInstanceOf(Date)
    expect(priorExport.checkpoint.pendingPartUploads).toEqual([])
  })
})

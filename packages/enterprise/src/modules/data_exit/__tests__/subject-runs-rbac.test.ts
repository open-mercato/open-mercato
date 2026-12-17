import { Readable } from 'node:stream'
import { POST as createRun } from '../api/runs/route'
import { GET as downloadPart } from '../api/runs/[id]/parts/[seq]/route'
import { serializeRun } from '../lib/serialize'
import * as apiContextMod from '../lib/apiContext'
import * as runStoreMod from '../lib/runStore'
import * as runServiceMod from '../lib/runService'
import * as runHooksMod from '../lib/runHooks'
import * as auditMod from '../lib/subjectAudit'
import * as downloadAuditMod from '../lib/downloadAudit'
import * as registryMod from '../lib/subjectRegistry'

jest.mock('../lib/apiContext', () => {
  const actual = jest.requireActual('../lib/apiContext')
  return {
    ...actual,
    resolveDataExitRequest: jest.fn(),
    authorizeSubjectScope: jest.fn(),
    runDataExitGuards: jest.fn(),
    loadAccessibleRun: jest.fn(),
    hasScopeFeatures: jest.fn(),
  }
})

jest.mock('../lib/runStore', () => {
  const actual = jest.requireActual('../lib/runStore')
  return {
    ...actual,
    createRunRecord: jest.fn(),
  }
})

jest.mock('../lib/runService', () => ({
  enqueueDataExitRun: jest.fn(async () => {}),
  createContainerPartStorage: jest.fn(),
}))

jest.mock('../lib/runHooks', () => ({
  emitRunEvent: jest.fn(async () => {}),
}))

jest.mock('../lib/subjectAudit', () => ({
  recordSubjectDsrAction: jest.fn(async () => {}),
}))

jest.mock('../lib/downloadAudit', () => ({
  recordPartDownload: jest.fn(async () => {}),
}))

jest.mock('../lib/subjectRegistry', () => {
  const actual = jest.requireActual('../lib/subjectRegistry')
  return {
    ...actual,
    buildSubjectPrivacyRegistry: jest.fn(),
  }
})

const resolveRequestMock = apiContextMod.resolveDataExitRequest as jest.Mock
const authorizeSubjectScopeMock = apiContextMod.authorizeSubjectScope as jest.Mock
const runGuardsMock = apiContextMod.runDataExitGuards as jest.Mock
const loadAccessibleRunMock = apiContextMod.loadAccessibleRun as jest.Mock
const hasScopeFeaturesMock = apiContextMod.hasScopeFeatures as jest.Mock
const createRunRecordMock = runStoreMod.createRunRecord as jest.Mock
const createStorageMock = runServiceMod.createContainerPartStorage as jest.Mock
const recordSubjectAuditMock = auditMod.recordSubjectDsrAction as jest.Mock
const buildRegistryMock = registryMod.buildSubjectPrivacyRegistry as jest.Mock

describe('subject runs RBAC and export_plain exemption', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const orgId = '00000000-0000-4000-8000-000000000002'
  const runId = '55555555-5555-4555-8555-555555555555'

  beforeEach(() => {
    jest.clearAllMocks()
    const actualRegistry = jest.requireActual('../lib/subjectRegistry').buildSubjectPrivacyRegistry([
      {
        id: 'customers',
        privacy: {
          dataClasses: [
            {
              id: 'customers.people',
              subjectKinds: ['customers:person'],
              tables: ['customer_entities'],
              handler: 'customersPrivacyHandler',
              eraseMode: 'delete',
              identifierKinds: ['email', 'person_id'],
            },
          ],
        },
      },
    ])
    buildRegistryMock.mockReturnValue(actualRegistry)
    void runHooksMod
    void downloadAuditMod
  })

  it('queues a kind=subject run in plain mode without requiring data_exit.export_plain', async () => {
    resolveRequestMock.mockResolvedValue({
      ok: true,
      ctx: {
        auth: { sub: 'dpo-1', tenantId, isApiKey: false },
        container: {},
        em: {},
      },
    })
    authorizeSubjectScopeMock.mockResolvedValue({
      ok: true,
      scope: { tenantId, organizationId: orgId },
    })
    runGuardsMock.mockResolvedValue({
      ok: true,
      payload: {},
      afterSuccess: jest.fn(async () => {}),
    })
    createRunRecordMock.mockResolvedValue({
      id: runId,
      tenantId,
      organizationId: orgId,
      kind: 'subject',
      mode: 'plain',
      status: 'queued',
      requestedByUserId: 'dpo-1',
    })

    const res = await createRun(
      new Request('http://localhost/api/data_exit/runs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'subject',
          organizationId: orgId,
          subjects: [{ kind: 'customers:person', id: 'p-1', maskedLabel: 'J*** D**' }],
          identifiers: [{ kind: 'national_id', value: '90010112345' }],
        }),
      }),
    )

    expect(res.status).toBe(202)
    expect(createRunRecordMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        kind: 'subject',
        mode: 'plain',
      }),
    )
    expect(hasScopeFeaturesMock).not.toHaveBeenCalled()
    expect(recordSubjectAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'export',
        resourceId: runId,
        identifierKinds: ['national_id'],
        subjectCount: 1,
      }),
    )
    const guardCallPayload = JSON.stringify(runGuardsMock.mock.calls[0][2].payload)
    expect(guardCallPayload).not.toContain('90010112345')
  })

  it('persists guarded export settings with the authorized scope and original subjects', async () => {
    resolveRequestMock.mockResolvedValue({
      ok: true,
      ctx: { auth: { sub: 'dpo-1', tenantId, isApiKey: false }, container: {}, em: {} },
    })
    authorizeSubjectScopeMock.mockResolvedValue({
      ok: true,
      scope: { tenantId, organizationId: orgId },
    })
    const afterSuccess = jest.fn(async () => {})
    runGuardsMock.mockResolvedValue({
      ok: true,
      payload: {
        includeFiles: false,
        partSizeBytes: 64 * 1024 * 1024,
        tenantId: runId,
        organizationId: null,
        kind: 'scope',
        subjects: [{ kind: 'customers:person', id: 'other-person' }],
        identifiers: [],
      },
      afterSuccess,
    })
    createRunRecordMock.mockResolvedValue({ id: runId, tenantId, organizationId: orgId, status: 'queued' })
    const subjects = [{ kind: 'customers:person', id: 'p-1' }]
    const identifiers = [{ kind: 'national_id', value: '90010112345' }]

    const response = await createRun(
      new Request('http://localhost/api/data_exit/runs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'subject',
          organizationId: orgId,
          includeFiles: true,
          partSizeBytes: 128 * 1024 * 1024,
          subjects,
          identifiers,
        }),
      }),
    )

    expect(response.status).toBe(202)
    expect(createRunRecordMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId,
        organizationId: orgId,
        kind: 'subject',
        mode: 'plain',
        includeFiles: false,
        partSizeBytes: 64 * 1024 * 1024,
        subjectRequest: { subjects, identifiers },
      }),
    )
    expect(afterSuccess).toHaveBeenCalledTimes(1)
  })

  it('allows downloading a plain subject part with data_exit.download + data_exit.subject_export (without export_plain)', async () => {
    resolveRequestMock.mockResolvedValue({
      ok: true,
      ctx: {
        auth: { sub: 'dpo-1', tenantId, isApiKey: false },
        container: {},
        em: {
          findOne: jest.fn(async () => ({
            seq: 1,
            storageKey: 'data_exit/part-1.zip',
            sizeBytes: '3',
            deletedAt: null,
          })),
        },
      },
    })
    loadAccessibleRunMock.mockResolvedValue({
      id: runId,
      tenantId,
      organizationId: orgId,
      kind: 'subject',
      mode: 'plain',
      status: 'completed',
    })
    hasScopeFeaturesMock.mockImplementation(async (_ctx, _scope, features: string[]) => {
      return features.every((f) => f === 'data_exit.download' || f === 'data_exit.subject_export')
    })
    createStorageMock.mockReturnValue({
      open: async () => Readable.from(Buffer.from('ZIP')),
    })

    const res = await downloadPart(
      new Request(`http://localhost/api/data_exit/runs/${runId}/parts/1`),
      { params: Promise.resolve({ id: runId, seq: '1' }) },
    )
    expect(res.status).toBe(200)
  })

  it('serializeRun omits raw identifier values from subjectRequest', () => {
    const serialized = serializeRun({
      id: runId,
      tenantId,
      organizationId: orgId,
      kind: 'subject',
      mode: 'plain',
      includeFiles: true,
      partSizeBytes: '1048576',
      moduleIds: null,
      status: 'completed',
      resumable: false,
      cancelRequested: false,
      scheduledFor: null,
      startedAt: new Date('2026-12-07T10:00:00.000Z'),
      finishedAt: new Date('2026-12-07T10:01:00.000Z'),
      retentionExpiresAt: null,
      requestedByUserId: 'dpo-1',
      progressJobId: null,
      totals: { records: 3, files: 1, bytes: 100, parts: 1 },
      estimate: null,
      subjectRequest: {
        subjects: [{ kind: 'customers:person', id: 'p-1', maskedLabel: 'J*** D**' }],
        identifiers: [{ kind: 'national_id', value: '90010112345' }],
      },
      attempt: 1,
      lastHeartbeatAt: null,
      errorCode: null,
      createdAt: new Date('2026-12-07T10:00:00.000Z'),
      updatedAt: new Date('2026-12-07T10:01:00.000Z'),
    } as any)

    expect(JSON.stringify(serialized)).not.toContain('90010112345')
    expect(serialized.subjectSummary).toEqual({
      count: 1,
      maskedLabels: ['J*** D**'],
      identifierKinds: ['national_id'],
    })
  })

  it('POST /runs strips archivePassword from guard payloads, stores it on createRunRecord, and serializeRun exposes only archiveEncrypted', async () => {
    const secret = 'Super-Secret-Archive-2026!'
    const afterSuccess = jest.fn(async () => {})
    resolveRequestMock.mockResolvedValue({
      ok: true,
      ctx: {
        auth: { sub: 'dpo-1', tenantId, isApiKey: false },
        em: {},
        container: {},
      },
    })
    authorizeSubjectScopeMock.mockResolvedValue({
      ok: true,
      scope: { tenantId, organizationId: orgId },
    })
    runGuardsMock.mockResolvedValue({
      ok: true,
      payload: {
        includeFiles: true,
        partSizeBytes: 64 * 1024 * 1024,
        archivePassword: 'guard-attempted-override',
      },
      afterSuccess,
    })
    createRunRecordMock.mockResolvedValue({
      id: runId,
      tenantId,
      organizationId: orgId,
      kind: 'subject',
      mode: 'plain',
      status: 'queued',
      archiveEncrypted: true,
      archivePassword: secret,
      requestedByUserId: 'dpo-1',
      progressJobId: null,
    })

    const res = await createRun(
      new Request('http://localhost/api/data_exit/runs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'subject',
          organizationId: orgId,
          includeFiles: true,
          subjects: [{ kind: 'customers:person', id: 'p-1' }],
          identifiers: [{ kind: 'email', value: 'anna@example.com' }],
          archivePassword: secret,
        }),
      }),
    )

    expect(res.status).toBe(202)
    expect(runGuardsMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        payload: expect.objectContaining({
          archiveEncrypted: true,
        }),
      }),
    )
    const guardCallPayload = runGuardsMock.mock.calls[0][2].payload as Record<string, unknown>
    expect('archivePassword' in guardCallPayload).toBe(false)
    expect(JSON.stringify(guardCallPayload)).not.toContain(secret)
    expect(recordSubjectAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        archiveEncrypted: true,
      }),
    )
    expect(JSON.stringify(recordSubjectAuditMock.mock.calls)).not.toContain(secret)

    expect(createRunRecordMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        archivePassword: secret,
      }),
    )

    const serialized = serializeRun({
      id: runId,
      tenantId,
      organizationId: orgId,
      kind: 'subject',
      mode: 'plain',
      includeFiles: true,
      archiveEncrypted: true,
      archivePassword: secret,
      partSizeBytes: '1048576',
      moduleIds: null,
      status: 'queued',
      resumable: false,
      cancelRequested: false,
      scheduledFor: null,
      startedAt: null,
      finishedAt: null,
      retentionExpiresAt: null,
      requestedByUserId: 'dpo-1',
      progressJobId: null,
      totals: { records: 0, files: 0, bytes: 0, parts: 0 },
      estimate: null,
      subjectRequest: null,
      attempt: 0,
      lastHeartbeatAt: null,
      errorCode: null,
      createdAt: new Date('2026-12-09T10:00:00.000Z'),
      updatedAt: new Date('2026-12-09T10:00:00.000Z'),
    } as any)
    expect(serialized.archiveEncrypted).toBe(true)
    expect(JSON.stringify(serialized)).not.toContain(secret)
    expect('archivePassword' in serialized).toBe(false)
  })

  it('POST /runs rejects archivePassword shorter than 8 characters', async () => {
    resolveRequestMock.mockResolvedValue({
      ok: true,
      ctx: {
        auth: { sub: 'dpo-1', tenantId, isApiKey: false },
        em: {},
        container: {},
      },
    })
    const res = await createRun(
      new Request('http://localhost/api/data_exit/runs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'subject',
          organizationId: orgId,
          subjects: [{ kind: 'customers:person', id: 'p-1' }],
          archivePassword: 'short',
        }),
      }),
    )
    expect(res.status).toBe(400)
    expect(createRunRecordMock).not.toHaveBeenCalled()
  })
})

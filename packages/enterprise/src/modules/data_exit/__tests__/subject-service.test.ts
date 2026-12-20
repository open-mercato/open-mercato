import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  DATA_EXIT_SUBJECT_ERASURE_DELEGATE_DI_KEY,
  DataExitSubjectError,
  type DataExitSubjectActor,
  type DataExitSubjectErasureDelegate,
} from '../../../lib/data-exit-subject-contract'
import {
  createDataExitSubjectService,
  signSubjectPreviewToken,
  verifySubjectPreviewToken,
} from '../lib/subjectService'
import * as estimatorMod from '../lib/subjectEstimator'
import * as resolverMod from '../lib/subjectResolver'
import * as registryMod from '../lib/subjectRegistry'
import * as runStoreMod from '../lib/runStore'
import * as runServiceMod from '../lib/runService'
import * as runHooksMod from '../lib/runHooks'
import * as auditMod from '../lib/subjectAudit'

jest.mock('../lib/subjectEstimator', () => ({ estimateSubjects: jest.fn() }))
jest.mock('../lib/subjectResolver', () => ({ resolveSubjects: jest.fn() }))
jest.mock('../lib/subjectRegistry', () => {
  const actual = jest.requireActual('../lib/subjectRegistry')
  return {
    ...actual,
    buildSubjectPrivacyRegistry: jest.fn(() => ({
      declarations: [],
      classes: [],
      subjectKinds: new Set(['customers:person', 'auth:user']),
      identifierKinds: [],
      normalizeModes: new Map(),
      notCovered: [],
    })),
  }
})
jest.mock('../lib/runStore', () => ({
  createOrFindRunByOriginKey: jest.fn(),
  findRun: jest.fn(),
  findRunByOriginKey: jest.fn(),
  isResumable: jest.fn(() => false),
  requestResume: jest.fn(),
}))
jest.mock('../lib/runService', () => ({ enqueueDataExitRun: jest.fn(async () => {}) }))
jest.mock('../lib/runHooks', () => ({ emitRunEvent: jest.fn(async () => {}) }))
jest.mock('../lib/subjectAudit', () => ({ recordSubjectDsrAction: jest.fn(async () => {}) }))

const estimateSubjectsMock = estimatorMod.estimateSubjects as jest.Mock
const resolveSubjectsMock = resolverMod.resolveSubjects as jest.Mock
const createOrFindRunMock = runStoreMod.createOrFindRunByOriginKey as jest.Mock
const findRunByOriginKeyMock = runStoreMod.findRunByOriginKey as jest.Mock
const enqueueRunMock = runServiceMod.enqueueDataExitRun as jest.Mock
const emitRunEventMock = runHooksMod.emitRunEvent as jest.Mock
void registryMod
void auditMod

describe('dataExitSubjectService', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const orgId = '00000000-0000-4000-8000-000000000002'
  const actor: DataExitSubjectActor = {
    userId: '00000000-0000-4000-8000-000000000099',
    tenantId,
    organizationId: orgId,
    isSuperAdmin: false,
    features: ['data_exit.subject_export', 'data_exit.subject_anonymize', 'data_exit.subject_delete'],
    allowedOrganizationIds: [orgId],
  }

  function makeContainer(delegate?: DataExitSubjectErasureDelegate) {
    return {
      hasRegistration: (key: string) => key === DATA_EXIT_SUBJECT_ERASURE_DELEGATE_DI_KEY && Boolean(delegate),
      resolve: (key: string, opts?: { allowUnregistered?: boolean }) => {
        if (key === DATA_EXIT_SUBJECT_ERASURE_DELEGATE_DI_KEY && delegate) return delegate
        if (opts?.allowUnregistered) return undefined
        const err = new Error(`Could not resolve '${key}'`)
        err.name = 'AwilixResolutionError'
        throw err
      },
    } as unknown as AwilixContainer
  }

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('signs and verifies preview tokens and rejects tampering or expiry', () => {
    const token = signSubjectPreviewToken({
      v: 1,
      action: 'export',
      tenantId,
      organizationId: orgId,
      subjects: [{ kind: 'customers:person', id: 'person-1' }],
      planDigest: 'abc123',
      exp: Date.now() + 60_000,
    })
    expect(token).not.toContain('@')
    const decoded = verifySubjectPreviewToken(token)
    expect(decoded.planDigest).toBe('abc123')

    expect(() => verifySubjectPreviewToken(`${token}tampered`)).toThrow(DataExitSubjectError)

    const expired = signSubjectPreviewToken({
      v: 1,
      action: 'export',
      tenantId,
      organizationId: orgId,
      subjects: [{ kind: 'customers:person', id: 'person-1' }],
      planDigest: 'abc123',
      exp: Date.now() - 1000,
    })
    expect(() => verifySubjectPreviewToken(expired)).toThrow(/expired/i)
  })

  it('reports export-only capability when erasure delegate is absent and delegates when present', async () => {
    const em = {} as EntityManager
    const serviceWithoutDelegate = createDataExitSubjectService({ container: makeContainer(), em })
    const caps1 = await serviceWithoutDelegate.getCapabilities({ tenantId, organizationId: orgId })
    expect(caps1).toEqual({
      available: true,
      actions: { export: true, anonymize: false, hard_delete: false },
      requireTwoPersonErasureApproval: false,
    })

    await expect(
      serviceWithoutDelegate.previewAction(actor, {
        scope: { tenantId, organizationId: orgId },
        action: 'anonymize',
        subjects: [{ kind: 'customers:person', id: 'p-1' }],
      }),
    ).rejects.toMatchObject({ code: 'erasure_runner_unavailable', status: 503 })

    const delegate: DataExitSubjectErasureDelegate = {
      isTwoPersonApprovalRequired: jest.fn(async () => true),
      previewErasure: jest.fn(async () => ({
        planReference: 'erase-plan-ref',
        planDigest: 'erase-digest',
        action: 'anonymize',
        scope: { tenantId, organizationId: orgId },
        subjects: [{ kind: 'customers:person', id: 'p-1' }],
        modules: [],
        retainedCategories: [],
        blockers: [],
        totals: { records: 2, files: 0, bytes: 0 },
        requiresIndependentApproval: true,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })),
      admitErasure: jest.fn(),
      approveRun: jest.fn(),
      retryRun: jest.fn(),
    }
    const serviceWithDelegate = createDataExitSubjectService({ container: makeContainer(delegate), em })
    const caps2 = await serviceWithDelegate.getCapabilities({ tenantId, organizationId: orgId })
    expect(caps2).toEqual({
      available: true,
      actions: { export: true, anonymize: true, hard_delete: true },
      requireTwoPersonErasureApproval: true,
    })
    const erasePreview = await serviceWithDelegate.previewAction(actor, {
      scope: { tenantId, organizationId: orgId },
      action: 'anonymize',
      subjects: [{ kind: 'customers:person', id: 'p-1' }],
    })
    expect(erasePreview.requiresIndependentApproval).toBe(true)
    expect(delegate.previewErasure).toHaveBeenCalledTimes(1)
  })

  it('previews and idempotently admits an export run, revalidating plan digest before creation', async () => {
    const em = {} as EntityManager
    const service = createDataExitSubjectService({ container: makeContainer(), em })
    const estimateResult = {
      classes: [{ classId: 'customers.people', moduleId: 'customers', sections: [], records: 3, files: 1, bytes: 2048, method: 'count', capped: false, status: 'ok' }],
      totals: { records: 3, files: 1, bytes: 2048 },
      notCovered: [],
    }
    estimateSubjectsMock.mockResolvedValue(estimateResult)
    findRunByOriginKeyMock.mockResolvedValue(null)

    const preview = await service.previewAction(actor, {
      scope: { tenantId, organizationId: orgId },
      action: 'export',
      subjects: [{ kind: 'customers:person', id: 'person-1' }],
    })
    expect(preview.totals.records).toBe(3)
    expect(preview.planReference).toBeTruthy()

    const mockRun = {
      id: '00000000-0000-4000-8000-000000000555',
      kind: 'subject',
      status: 'queued',
      tenantId,
      organizationId: orgId,
      originKey: 'privacy:req1:att1',
      progressJobId: null,
      retentionExpiresAt: null,
      createdAt: new Date('2026-12-10T10:00:00Z'),
      finishedAt: null,
      errorCode: null,
      resumable: false,
      requestedByUserId: actor.userId,
    }
    createOrFindRunMock.mockResolvedValue({ run: mockRun, created: true })

    const admitted = await service.admitAction({
      actor,
      scope: { tenantId, organizationId: orgId },
      action: 'export',
      subjects: [{ kind: 'customers:person', id: 'person-1' }],
      planReference: preview.planReference,
      planDigest: preview.planDigest,
      originKey: 'privacy:req1:att1',
      originRef: { kind: 'privacy_request', requestId: 'req1', attemptId: 'att1', receipt: 'PRV-1111-2222-3333' },
    })
    expect(admitted.created).toBe(true)
    expect(admitted.run.runId).toBe(mockRun.id)
    expect(enqueueRunMock).toHaveBeenCalledWith(mockRun.id)
    expect(emitRunEventMock).toHaveBeenCalledTimes(1)

    // Replay returns existing run without re-enqueuing
    findRunByOriginKeyMock.mockResolvedValue(mockRun)
    const replay = await service.admitAction({
      actor,
      scope: { tenantId, organizationId: orgId },
      action: 'export',
      subjects: [{ kind: 'customers:person', id: 'person-1' }],
      planReference: preview.planReference,
      planDigest: preview.planDigest,
      originKey: 'privacy:req1:att1',
      originRef: { kind: 'privacy_request', requestId: 'req1', attemptId: 'att1', receipt: 'PRV-1111-2222-3333' },
    })
    expect(replay.created).toBe(false)
    expect(enqueueRunMock).toHaveBeenCalledTimes(1)

    // Drift detection when estimate changes before first admission
    findRunByOriginKeyMock.mockResolvedValue(null)
    estimateSubjectsMock.mockResolvedValue({
      ...estimateResult,
      classes: [{ ...estimateResult.classes[0], records: 99 }],
      totals: { records: 99, files: 1, bytes: 2048 },
    })
    await expect(
      service.admitAction({
        actor,
        scope: { tenantId, organizationId: orgId },
        action: 'export',
        subjects: [{ kind: 'customers:person', id: 'person-1' }],
        planReference: preview.planReference,
        planDigest: preview.planDigest,
        originKey: 'privacy:req1:att2',
        originRef: { kind: 'privacy_request', requestId: 'req1', attemptId: 'att2', receipt: 'PRV-1111-2222-3333' },
      }),
    ).rejects.toMatchObject({ code: 'plan_mismatch', status: 409 })
  })

  it('rejects cross-scope and unauthorized subject resolution', async () => {
    const em = {} as EntityManager
    const service = createDataExitSubjectService({ container: makeContainer(), em })
    resolveSubjectsMock.mockResolvedValue({ subjects: [], unmatchedKinds: [], scanIncomplete: false })

    await expect(
      service.resolveSubjects(actor, {
        scope: { tenantId, organizationId: '00000000-0000-4000-8000-000000000999' },
        identifiers: [{ kind: 'email', value: 'a@example.com' }],
      }),
    ).rejects.toMatchObject({ code: 'scope_forbidden', status: 403 })

    await expect(
      service.resolveSubjects(
        { ...actor, features: ['privacy.requests.view'] },
        {
          scope: { tenantId, organizationId: orgId },
          identifiers: [{ kind: 'email', value: 'a@example.com' }],
        },
      ),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 })
  })

  it('verifies preview plan references, enforces data_exit.export_tenant for tenant-wide scope, retries resumable exports, and delegates erasure run status', async () => {
    const em = {} as EntityManager
    const service = createDataExitSubjectService({ container: makeContainer(), em })
    const estimateResult = {
      classes: [{ classId: 'customers.people', moduleId: 'customers', sections: [], records: 2, files: 0, bytes: 512, method: 'count', capped: false, status: 'ok' }],
      totals: { records: 2, files: 0, bytes: 512 },
      notCovered: [],
    }
    estimateSubjectsMock.mockResolvedValue(estimateResult)

    const preview = await service.previewAction(actor, {
      scope: { tenantId, organizationId: orgId },
      action: 'export',
      subjects: [{ kind: 'customers:person', id: 'person-1' }],
    })

    // Valid planReference verifies cleanly even without expectedAction
    const verified = await service.verifyPlanReference!(actor, {
      scope: { tenantId, organizationId: orgId },
      planReference: preview.planReference,
      subjects: [{ kind: 'customers:person', id: 'person-1' }],
    })
    expect(verified.action).toBe('export')
    expect(verified.planDigest).toBe(preview.planDigest)

    // Tampered/bogus planReference rejected
    await expect(
      service.verifyPlanReference!(actor, {
        scope: { tenantId, organizationId: orgId },
        planReference: 'bogus-plan-token-value',
        subjects: [{ kind: 'customers:person', id: 'person-1' }],
      }),
    ).rejects.toMatchObject({ code: 'invalid_plan', status: 409 })

    // Live estimate drift rejected at verifyPlanReference
    estimateSubjectsMock.mockResolvedValue({
      ...estimateResult,
      classes: [{ ...estimateResult.classes[0], records: 7 }],
      totals: { records: 7, files: 0, bytes: 512 },
    })
    await expect(
      service.verifyPlanReference!(actor, {
        scope: { tenantId, organizationId: orgId },
        planReference: preview.planReference,
        subjects: [{ kind: 'customers:person', id: 'person-1' }],
      }),
    ).rejects.toMatchObject({ code: 'plan_mismatch', status: 409 })

    // Tenant-wide scope requires data_exit.export_tenant for non-superadmin
    await expect(
      service.previewAction(
        { ...actor, allowedOrganizationIds: null },
        { scope: { tenantId, organizationId: null }, action: 'export', subjects: [{ kind: 'customers:person', id: 'person-1' }] },
      ),
    ).rejects.toMatchObject({ code: 'scope_forbidden', status: 403 })

    // Resumable incomplete export run retries via requestResume + enqueueDataExitRun
    const incompleteRun = {
      id: '00000000-0000-4000-8000-000000000777',
      kind: 'subject',
      status: 'incomplete',
      tenantId,
      organizationId: orgId,
      originKey: 'privacy:req-r:att-r',
      progressJobId: null,
      retentionExpiresAt: null,
      createdAt: new Date('2026-12-10T10:00:00Z'),
      finishedAt: null,
      errorCode: 'worker_crash',
      resumable: true,
      requestedByUserId: actor.userId,
    }
    ;(runStoreMod.findRun as jest.Mock).mockResolvedValueOnce(incompleteRun)
    ;(runStoreMod.requestResume as jest.Mock).mockResolvedValueOnce({
      ok: true,
      enqueue: true,
      run: { ...incompleteRun, status: 'queued', resumable: false, errorCode: null },
    })
    const retried = await service.retryRun(actor, {
      scope: { tenantId, organizationId: orgId },
      runId: incompleteRun.id,
    })
    expect(retried.status).toBe('queued')
    expect(runStoreMod.requestResume).toHaveBeenCalledWith(em, incompleteRun, undefined, { allowIncompleteSubject: true })
    expect(enqueueRunMock).toHaveBeenCalledWith(incompleteRun.id)

    ;(runStoreMod.findRun as jest.Mock).mockResolvedValueOnce({ ...incompleteRun, resumable: false })
    await expect(service.retryRun(actor, {
      scope: { tenantId, organizationId: orgId },
      runId: incompleteRun.id,
    })).rejects.toMatchObject({ code: 'retry_unavailable' })
    expect(runStoreMod.requestResume).toHaveBeenCalledTimes(1)

    // Erasure delegate status forwarding preserves destructive action & independent approval metadata
    const delegate: DataExitSubjectErasureDelegate = {
      isTwoPersonApprovalRequired: jest.fn(async () => true),
      previewErasure: jest.fn(),
      admitErasure: jest.fn(),
      approveRun: jest.fn(),
      retryRun: jest.fn(),
      getRunStatus: jest.fn(async () => ({
        runId: '00000000-0000-4000-8000-000000000888',
        kind: 'subject_erasure',
        action: 'hard_delete',
        status: 'pending_approval',
        tenantId,
        organizationId: orgId,
        originKey: 'privacy:req-e:att-e',
        progressJobId: null,
        requiresIndependentApproval: true,
        appliedEffects: false,
        archiveExpired: false,
        retentionExpiresAt: null,
        createdAt: new Date('2026-12-10T10:00:00Z').toISOString(),
        finishedAt: null,
        errorCode: null,
        retryable: false,
      })),
    }
    const delegatedService = createDataExitSubjectService({ container: makeContainer(delegate), em })
    const status = await delegatedService.getRunStatus(
      actor,
      { tenantId, organizationId: orgId },
      '00000000-0000-4000-8000-000000000888',
    )
    expect(status?.action).toBe('hard_delete')
    expect(status?.requiresIndependentApproval).toBe(true)
  })

  it('rejects unknown subject kinds in previewAction, verifyPlanReference, and admitAction', async () => {
    const em = {} as EntityManager
    const service = createDataExitSubjectService({ container: makeContainer(), em })
    const forged = [{ kind: 'sales:sales_order', id: 'order-1' }]

    await expect(
      service.previewAction(actor, {
        scope: { tenantId, organizationId: orgId },
        action: 'export',
        subjects: forged,
      }),
    ).rejects.toMatchObject({ code: 'validation_failed', status: 422 })

    const forgedToken = signSubjectPreviewToken({
      v: 1,
      action: 'export',
      tenantId,
      organizationId: orgId,
      subjects: forged,
      planDigest: 'abc123',
      exp: Date.now() + 60_000,
    })

    await expect(
      service.verifyPlanReference!(actor, {
        scope: { tenantId, organizationId: orgId },
        planReference: forgedToken,
        subjects: forged,
      }),
    ).rejects.toMatchObject({ code: 'validation_failed', status: 422 })

    findRunByOriginKeyMock.mockResolvedValue(null)
    await expect(
      service.admitAction({
        actor,
        scope: { tenantId, organizationId: orgId },
        action: 'export',
        subjects: forged,
        planReference: forgedToken,
        planDigest: 'abc123',
        originKey: 'privacy:forged:1',
        originRef: { kind: 'privacy_request', requestId: 'req-forged', attemptId: 'att-1', receipt: 'PRV-FORGED' },
      }),
    ).rejects.toMatchObject({ code: 'validation_failed', status: 422 })
    expect(estimateSubjectsMock).not.toHaveBeenCalled()
  })
})

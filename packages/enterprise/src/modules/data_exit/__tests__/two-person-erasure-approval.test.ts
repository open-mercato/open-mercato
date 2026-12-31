import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import * as apiContextMod from '../lib/apiContext'
import { approveErasureRun, rejectErasureRun } from '../lib/runStore'
import { createDataExitSubjectErasureDelegate } from '../lib/subjectErasureDelegate'
import * as subjectErasureServiceMod from '../lib/subjectErasureService'
import { createDataExitSubjectErasureService } from '../lib/subjectErasureService'
import { buildSubjectPrivacyRegistry } from '../lib/subjectRegistry'
import { DataExitError } from '../lib/tableJsonExporter'
import { POST as submitPost } from '../api/subjects/erasure/route'
import { POST as batchSubmitPost } from '../api/subjects/erasure/batch/route'
import { POST as approvalPreviewPost } from '../api/runs/[id]/approval-preview/route'
import { POST as approvePost } from '../api/runs/[id]/approve/route'
import { POST as rejectPost } from '../api/runs/[id]/reject/route'
import type { DataExitRun } from '../data/entities'
import type { DataExitSubjectActor } from '../../../lib/data-exit-subject-contract'

jest.mock('../lib/subjectAudit', () => ({
  recordSubjectDsrAction: jest.fn(async () => undefined),
  recordSubjectErasureDsrAction: jest.fn(async () => undefined),
}))
jest.mock('../events', () => ({
  emitDataExitEvent: jest.fn(async () => undefined),
}))

const TENANT_ID = '00000000-0000-4000-8000-000000000001'
const OTHER_TENANT_ID = '00000000-0000-4000-8000-000000000099'
const ORG_ID = '00000000-0000-4000-8000-000000000010'
const PERSON_ID = '00000000-0000-4000-8000-000000000101'
const PERSON_2_ID = '00000000-0000-4000-8000-000000000102'
const RUN_ID = '00000000-0000-4000-8000-000000000201'
const REQUESTER_USER_ID = '00000000-0000-4000-8000-000000000301'
const APPROVER_USER_ID = '00000000-0000-4000-8000-000000000302'
const API_KEY_ID = '00000000-0000-4000-8000-000000000401'
const APPROVER_API_KEY_ID = '00000000-0000-4000-8000-000000000402'

function buildRegistry() {
  return buildSubjectPrivacyRegistry([
    {
      id: 'customers',
      privacy: {
        dataClasses: [
          {
            id: 'customers.people',
            subjectKinds: ['customers:person'],
            tables: ['customer_entities'],
            handler: 'customersPrivacyHandler',
            eraseMode: 'anonymize',
            erasePhase: 'root',
            capabilities: ['export', 'erase'],
          },
        ],
      },
    },
  ])
}

function createServiceHarness(options: {
  now?: Date
  apiKeyRows?: Record<string, Array<Record<string, unknown>>>
} = {}) {
  const now = options.now ?? new Date('2026-12-24T04:00:00.000Z')
  const runs = new Map<string, DataExitRun>()
  let runSeq = 0

  const execute = jest.fn(async (sql: string, params?: unknown[]) => {
    if (sql.includes('from api_keys') && Array.isArray(params) && typeof params[0] === 'string') {
      return options.apiKeyRows?.[params[0]] ?? []
    }
    return []
  })

  const makeManager = () => ({
    execute,
    getConnection: () => ({ execute }),
    findOne: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
      if (typeof where.id === 'string') {
        const hit = runs.get(where.id)
        if (!hit) return null
        if (where.deletedAt === null && hit.deletedAt) return null
        return hit
      }
      if (typeof where.originKey === 'string') {
        for (const run of runs.values()) {
          if (run.originKey === where.originKey && run.tenantId === where.tenantId && !run.deletedAt) {
            return run
          }
        }
      }
      return null
    }),
    find: jest.fn(async () => Array.from(runs.values())),
    create: jest.fn((_entity: unknown, props: Record<string, unknown>) => {
      runSeq += 1
      const id = `00000000-0000-4000-8000-00000000${String(500 + runSeq).padStart(4, '0')}`
      return {
        id,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        ...props,
      } as unknown as DataExitRun
    }),
    persist: jest.fn((entity: DataExitRun) => {
      runs.set(entity.id, entity)
    }),
    flush: jest.fn(async () => undefined),
  })

  const txManager = makeManager()
  const em = {
    fork: () => ({
      ...txManager,
      transactional: async <T>(cb: (tx: typeof txManager) => Promise<T>) => cb(txManager),
    }),
    transactional: async <T>(cb: (tx: typeof txManager) => Promise<T>) => cb(txManager),
  } as unknown as EntityManager

  const container = createContainer().register({
    em: asValue(em),
    moduleConfigService: asValue({ getRecord: async () => ({ value: true }) }),
    customersPrivacyHandler: asValue({
      exportSubject: async () => ({ sections: [] }),
      eraseSubject: async () => ({
        deleted: 0,
        anonymized: 1,
        retained: [],
        blockers: [],
        touched: [],
        filesToDelete: [],
      }),
    }),
  })
  const enqueue = jest.fn(async () => undefined)
  const service = createDataExitSubjectErasureService({
    container,
    em,
    enqueue,
    now: () => now,
    secret: 'two-person-test-secret',
    registry: buildRegistry(),
  })
  const delegate = createDataExitSubjectErasureDelegate({
    container,
    em,
    enqueue,
    now: () => now,
    secret: 'two-person-test-secret',
    registry: buildRegistry(),
  })

  return { service, delegate, runs, em, enqueue, execute, now }
}

describe('two-person erasure approval security (#13876)', () => {
  beforeEach(() => {
    jest.restoreAllMocks()
  })

  it('stores the API key owner as requestedByUserId on single erasure and blocks same-person human approval', async () => {
    const { service, runs, enqueue } = createServiceHarness()
    const apiKeyRequester = {
      actorUserId: `api_key:${API_KEY_ID}`,
      isApiKey: true,
      apiKeyOwnerUserId: REQUESTER_USER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      via: 'api' as const,
    }
    const target = { subjects: [{ kind: 'customers:person', id: PERSON_ID }] }

    const preview = await service.previewErasure(apiKeyRequester, { mode: 'anonymize', target })
    const submitted = await service.submitErasure(apiKeyRequester, {
      mode: 'anonymize',
      target,
      planHash: preview.planHash,
      confirmationText: preview.confirmationPhrase,
    })

    expect(submitted.status).toBe('pending_approval')
    const run = runs.get(submitted.runId)!
    expect(run.requestedByUserId).toBe(REQUESTER_USER_ID)
    expect(enqueue).not.toHaveBeenCalled()

    // Same person using their browser/JWT session cannot preview approval or approve
    const sameHuman = {
      actorUserId: REQUESTER_USER_ID,
      isApiKey: false,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      via: 'api' as const,
    }
    await expect(service.approvalPreview(sameHuman, run)).rejects.toMatchObject({
      code: 'self_approval_forbidden',
    })
    await expect(
      service.approveErasure(sameHuman, run, {
        freshPlanHash: 'v1.forged.sig',
        confirmationText: preview.confirmationPhrase,
      }),
    ).rejects.toMatchObject({ code: 'self_approval_forbidden' })

    // Any API key (even owned by a second user) cannot approve or preview approval
    const secondUserApiKey = {
      actorUserId: `api_key:${APPROVER_API_KEY_ID}`,
      isApiKey: true,
      apiKeyOwnerUserId: APPROVER_USER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      via: 'api' as const,
    }
    await expect(service.approvalPreview(secondUserApiKey, run)).rejects.toMatchObject({
      code: 'api_key_approval_forbidden',
    })
    await expect(
      service.approveErasure(secondUserApiKey, run, {
        freshPlanHash: 'v1.forged.sig',
        confirmationText: preview.confirmationPhrase,
      }),
    ).rejects.toMatchObject({ code: 'api_key_approval_forbidden' })

    // Distinct second human admin CAN preview and approve
    const secondHuman = {
      actorUserId: APPROVER_USER_ID,
      isApiKey: false,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      via: 'api' as const,
    }
    const approvalPreview = await service.approvalPreview(secondHuman, run)
    expect(approvalPreview.canApply).toBe(true)
    const approved = await service.approveErasure(secondHuman, run, {
      freshPlanHash: approvalPreview.planHash,
      confirmationText: approvalPreview.confirmationPhrase,
    })
    expect(approved.status).toBe('queued')
    expect(run.approvedByUserId).toBe(APPROVER_USER_ID)
    expect(enqueue).toHaveBeenCalledWith(run.id)
  })

  it('stores the API key owner as requestedByUserId on batch erasure runs and enforces two-person checks', async () => {
    const { service, runs } = createServiceHarness()
    const apiKeyRequester = {
      actorUserId: `api_key:${API_KEY_ID}`,
      isApiKey: true,
      apiKeyOwnerUserId: REQUESTER_USER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      via: 'api' as const,
    }
    const subjects = [
      { kind: 'customers:person', id: PERSON_ID },
      { kind: 'customers:person', id: PERSON_2_ID },
    ]
    const preview = await service.previewBatchErasure(apiKeyRequester, { mode: 'anonymize', subjects })
    const submitted = await service.submitBatchErasure(apiKeyRequester, {
      mode: 'anonymize',
      subjects,
      planHash: preview.planHash,
      confirmationText: preview.confirmationPhrase,
    })

    expect(submitted.pendingApprovalCount).toBe(2)
    expect(submitted.queuedCount).toBe(0)
    for (const item of submitted.items) {
      expect(item.status).toBe('pending_approval')
      if (item.status === 'pending_approval') {
        const run = runs.get(item.runId)!
        expect(run.requestedByUserId).toBe(REQUESTER_USER_ID)
        await expect(
          service.approvalPreview(
            { actorUserId: REQUESTER_USER_ID, isApiKey: false, tenantId: TENANT_ID, organizationId: ORG_ID, via: 'api' },
            run,
          ),
        ).rejects.toMatchObject({ code: 'self_approval_forbidden' })
      }
    }
  })

  it('falls back to api_keys table lookup when apiKeyOwnerUserId is omitted (e.g. deferred privacy dispatch)', async () => {
    const { service, runs, execute } = createServiceHarness({
      apiKeyRows: {
        [API_KEY_ID]: [
          {
            sessionUserId: null,
            sessionTokenHash: null,
            sessionToken: null,
            createdBy: REQUESTER_USER_ID,
            tenantId: TENANT_ID,
          },
        ],
      },
    })
    const deferredApiKeyCaller = {
      actorUserId: `api_key:${API_KEY_ID}`,
      isApiKey: true,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      via: 'api' as const,
    }
    const target = { subjects: [{ kind: 'customers:person', id: PERSON_ID }] }
    const preview = await service.previewErasure(deferredApiKeyCaller, { mode: 'anonymize', target })
    const submitted = await service.submitErasure(deferredApiKeyCaller, {
      mode: 'anonymize',
      target,
      planHash: preview.planHash,
      confirmationText: preview.confirmationPhrase,
    })

    expect(execute).toHaveBeenCalled()
    expect(runs.get(submitted.runId)?.requestedByUserId).toBe(REQUESTER_USER_ID)
  })

  it('fails closed on cross-tenant or malformed session-bound API keys when resolving requester owner', async () => {
    const { service, runs } = createServiceHarness({
      apiKeyRows: {
        [API_KEY_ID]: [
          {
            sessionUserId: null,
            sessionTokenHash: 'hash-present',
            sessionToken: null,
            createdBy: REQUESTER_USER_ID,
            tenantId: TENANT_ID,
          },
        ],
        [APPROVER_API_KEY_ID]: [
          {
            sessionUserId: null,
            sessionTokenHash: null,
            sessionToken: null,
            createdBy: REQUESTER_USER_ID,
            tenantId: OTHER_TENANT_ID,
          },
        ],
      },
    })
    const target = { subjects: [{ kind: 'customers:person', id: PERSON_ID }] }

    // Malformed session-bound key with null sessionUserId must NOT fall back to createdBy
    const sessionKeyCaller = {
      actorUserId: `api_key:${API_KEY_ID}`,
      isApiKey: true,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      via: 'api' as const,
    }
    const preview1 = await service.previewErasure(sessionKeyCaller, { mode: 'anonymize', target })
    const sub1 = await service.submitErasure(sessionKeyCaller, {
      mode: 'anonymize',
      target,
      planHash: preview1.planHash,
      confirmationText: preview1.confirmationPhrase,
    })
    expect(runs.get(sub1.runId)?.requestedByUserId).toBeNull()

    // Cross-tenant key must NOT resolve owner
    const target2 = { subjects: [{ kind: 'customers:person', id: PERSON_2_ID }] }
    const crossTenantKeyCaller = {
      actorUserId: `api_key:${APPROVER_API_KEY_ID}`,
      isApiKey: true,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      via: 'api' as const,
    }
    const preview2 = await service.previewErasure(crossTenantKeyCaller, { mode: 'anonymize', target: target2 })
    const sub2 = await service.submitErasure(crossTenantKeyCaller, {
      mode: 'anonymize',
      target: target2,
      planHash: preview2.planHash,
      confirmationText: preview2.confirmationPhrase,
    })
    expect(runs.get(sub2.runId)?.requestedByUserId).toBeNull()
  })

  it('refuses approval for legacy pending runs with null requestedByUserId, but allows a human approver to reject them', async () => {
    const { service, delegate, runs, em, now } = createServiceHarness()
    const legacyRun = {
      id: RUN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      kind: 'subject_anonymize',
      erasurePolicy: 'strict',
      status: 'pending_approval',
      requestedByUserId: null,
      approvalExpiresAt: new Date(now.getTime() + 60_000),
      subjectRequest: { subjects: [{ kind: 'customers:person', id: PERSON_ID }] },
      subjectKeys: [`subject:customers:person:${PERSON_ID}`],
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    } as unknown as DataExitRun
    runs.set(legacyRun.id, legacyRun)

    const humanApprover = {
      actorUserId: APPROVER_USER_ID,
      isApiKey: false,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      via: 'api' as const,
    }

    // Service approvalPreview + approveErasure refuse unknown requester
    await expect(service.approvalPreview(humanApprover, legacyRun)).rejects.toMatchObject({
      code: 'approval_requester_unknown',
    })
    await expect(
      service.approveErasure(humanApprover, legacyRun, {
        freshPlanHash: 'v1.any.sig',
        confirmationText: 'ANONYMIZE 1 SUBJECT',
      }),
    ).rejects.toMatchObject({ code: 'approval_requester_unknown' })

    // Store-level approveErasureRun also refuses unknown requester and API keys directly
    await expect(
      approveErasureRun(em, legacyRun.id, {
        approverUserId: APPROVER_USER_ID,
        freshPlanDigest: 'digest',
        now,
      }),
    ).rejects.toMatchObject({ code: 'approval_requester_unknown' })
    await expect(
      approveErasureRun(em, legacyRun.id, {
        approverUserId: `api_key:${APPROVER_API_KEY_ID}`,
        freshPlanDigest: 'digest',
        now,
      }),
    ).rejects.toMatchObject({ code: 'api_key_approval_forbidden' })

    // Privacy delegate maps unknown requester and API key approver to 403 approval_forbidden
    const delegateApprover: DataExitSubjectActor = {
      userId: APPROVER_USER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      isSuperAdmin: false,
      features: ['data_exit.subject_anonymize', 'data_exit.subject_erasure_approve'],
      allowedOrganizationIds: [ORG_ID],
      isApiKey: false,
    }
    await expect(
      delegate.approveRun(delegateApprover, {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        runId: legacyRun.id,
        approvalProof: 'v1.any.sig',
      }),
    ).rejects.toMatchObject({ code: 'approval_forbidden', status: 403 })

    await expect(
      delegate.approveRun(
        { ...delegateApprover, userId: `api_key:${APPROVER_API_KEY_ID}`, isApiKey: true },
        {
          scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
          runId: legacyRun.id,
          approvalProof: 'v1.any.sig',
        },
      ),
    ).rejects.toMatchObject({ code: 'approval_forbidden', status: 403 })

    // API key cannot reject legacy run either
    await expect(
      rejectErasureRun(em, legacyRun.id, {
        rejectorUserId: `api_key:${APPROVER_API_KEY_ID}`,
        reasonCode: 'other',
        now,
      }),
    ).rejects.toMatchObject({ code: 'api_key_approval_forbidden' })

    // Human approver CAN safely reject (cancel) the legacy pending run so the subject is not stranded
    const rejected = await service.rejectErasure(humanApprover, legacyRun, { reasonCode: 'other' })
    expect(rejected).toEqual({ runId: legacyRun.id, status: 'cancelled' })
    expect(legacyRun.status).toBe('cancelled')
    expect(legacyRun.rejectedByUserId).toBe(APPROVER_USER_ID)
  })

  it('HTTP routes pass apiKeyOwnerUserId on submit/batch and refuse API keys + unknown requesters with 403', async () => {
    const apiKeyCtx = {
      auth: {
        sub: `api_key:${API_KEY_ID}`,
        tenantId: TENANT_ID,
        orgId: ORG_ID,
        isApiKey: true,
        keyId: API_KEY_ID,
        userId: REQUESTER_USER_ID,
      },
      container: {} as unknown as apiContextMod.DataExitRequestContext['container'],
      em: {} as unknown as EntityManager,
      rbac: {} as unknown as apiContextMod.DataExitRequestContext['rbac'],
      access: { tenantId: TENANT_ID, isSuperAdmin: false, allowedOrganizationIds: [ORG_ID] },
      organizations: new Map(),
    } as unknown as apiContextMod.DataExitRequestContext

    const humanCtx = {
      auth: { sub: APPROVER_USER_ID, tenantId: TENANT_ID, orgId: ORG_ID, isApiKey: false },
      container: {} as unknown as apiContextMod.DataExitRequestContext['container'],
      em: {} as unknown as EntityManager,
      rbac: {} as unknown as apiContextMod.DataExitRequestContext['rbac'],
      access: { tenantId: TENANT_ID, isSuperAdmin: false, allowedOrganizationIds: [ORG_ID] },
      organizations: new Map(),
    } as unknown as apiContextMod.DataExitRequestContext

    const resolveSpy = jest.spyOn(apiContextMod, 'resolveDataExitRequest')
    const loadRunSpy = jest.spyOn(apiContextMod, 'loadAccessibleRun')
    const guardsSpy = jest.spyOn(apiContextMod, 'runDataExitGuards')
    jest.spyOn(apiContextMod, 'authorizeErasureScope').mockResolvedValue({
      ok: true,
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
    })
    jest.spyOn(apiContextMod, 'hasScopeFeatures').mockResolvedValue(true)

    // 1. Single and batch submit forward apiKeyOwnerUserId
    resolveSpy.mockResolvedValue({ ok: true, ctx: apiKeyCtx })
    guardsSpy.mockResolvedValue({ ok: true, payload: {}, afterSuccess: async () => undefined })
    const submitMock = jest.fn().mockResolvedValue({
      runId: RUN_ID,
      status: 'pending_approval',
      approvalExpiresAt: '2026-12-27T04:00:00.000Z',
      progressJobId: null,
    })
    const batchSubmitMock = jest.fn().mockResolvedValue({
      queuedCount: 0,
      pendingApprovalCount: 1,
      skippedCount: 0,
      items: [],
    })
    const svcSpy = jest.spyOn(subjectErasureServiceMod, 'createDataExitSubjectErasureService')
    svcSpy.mockReturnValue({
      submitErasure: submitMock,
      submitBatchErasure: batchSubmitMock,
      approvalPreview: jest.fn().mockRejectedValue(new DataExitError('approval_requester_unknown')),
      approveErasure: jest.fn().mockRejectedValue(new DataExitError('approval_requester_unknown')),
      rejectErasure: jest.fn(),
    } as unknown as ReturnType<typeof createDataExitSubjectErasureService>)

    const singleRes = await submitPost(
      new Request('http://localhost/api/data_exit/subjects/erasure', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          organizationId: ORG_ID,
          mode: 'anonymize',
          target: { subjects: [{ kind: 'customers:person', id: PERSON_ID }] },
          planHash: 'v1.tokenpayload.signature',
          confirmationText: 'ANONYMIZE 1 SUBJECT',
        }),
      }),
    )
    expect(singleRes.status).toBe(202)
    expect(submitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: `api_key:${API_KEY_ID}`,
        isApiKey: true,
        apiKeyOwnerUserId: REQUESTER_USER_ID,
      }),
      expect.anything(),
    )

    const batchRes = await batchSubmitPost(
      new Request('http://localhost/api/data_exit/subjects/erasure/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          organizationId: ORG_ID,
          mode: 'anonymize',
          subjects: [{ kind: 'customers:person', id: PERSON_ID }],
          planHash: 'v1.tokenpayload.signature',
          confirmationText: 'ANONYMIZE 1 SUBJECT',
        }),
      }),
    )
    expect(batchRes.status).toBe(202)
    expect(batchSubmitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: `api_key:${API_KEY_ID}`,
        isApiKey: true,
        apiKeyOwnerUserId: REQUESTER_USER_ID,
      }),
      expect.anything(),
    )

    // 2. API key calling approval-preview, approve, and reject is refused with 403 before loading run or running guards
    loadRunSpy.mockClear()
    guardsSpy.mockClear()

    const previewApiKeyRes = await approvalPreviewPost(
      new Request(`http://localhost/api/data_exit/runs/${RUN_ID}/approval-preview`, { method: 'POST' }),
      { params: Promise.resolve({ id: RUN_ID }) },
    )
    expect(previewApiKeyRes.status).toBe(403)
    expect(await previewApiKeyRes.json()).toMatchObject({
      code: 'api_key_approval_forbidden',
      errorCode: 'data_exit.erasure.api_key_approval_forbidden',
    })

    const approveApiKeyRes = await approvePost(
      new Request(`http://localhost/api/data_exit/runs/${RUN_ID}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ freshPlanHash: 'v1.approvertoken.sig', confirmationText: 'ANONYMIZE 1 SUBJECT' }),
      }),
      { params: Promise.resolve({ id: RUN_ID }) },
    )
    expect(approveApiKeyRes.status).toBe(403)
    expect(await approveApiKeyRes.json()).toMatchObject({
      code: 'api_key_approval_forbidden',
      errorCode: 'data_exit.erasure.api_key_approval_forbidden',
    })

    const rejectApiKeyRes = await rejectPost(
      new Request(`http://localhost/api/data_exit/runs/${RUN_ID}/reject`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reasonCode: 'other' }),
      }),
      { params: Promise.resolve({ id: RUN_ID }) },
    )
    expect(rejectApiKeyRes.status).toBe(403)
    expect(await rejectApiKeyRes.json()).toMatchObject({
      code: 'api_key_approval_forbidden',
      errorCode: 'data_exit.erasure.api_key_approval_forbidden',
    })
    expect(loadRunSpy).not.toHaveBeenCalled()
    expect(guardsSpy).not.toHaveBeenCalled()

    // 3. Human calling approval-preview / approve on unknown-requester run gets 403 approval_requester_unknown
    resolveSpy.mockResolvedValue({ ok: true, ctx: humanCtx })
    loadRunSpy.mockResolvedValue({
      id: RUN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      kind: 'subject_anonymize',
      erasurePolicy: 'strict',
      status: 'pending_approval',
      requestedByUserId: null,
    } as unknown as DataExitRun)

    const previewUnknownRes = await approvalPreviewPost(
      new Request(`http://localhost/api/data_exit/runs/${RUN_ID}/approval-preview`, { method: 'POST' }),
      { params: Promise.resolve({ id: RUN_ID }) },
    )
    expect(previewUnknownRes.status).toBe(403)
    expect(await previewUnknownRes.json()).toMatchObject({
      code: 'approval_requester_unknown',
      errorCode: 'data_exit.erasure.approval_requester_unknown',
    })

    const approveUnknownRes = await approvePost(
      new Request(`http://localhost/api/data_exit/runs/${RUN_ID}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ freshPlanHash: 'v1.approvertoken.sig', confirmationText: 'ANONYMIZE 1 SUBJECT' }),
      }),
      { params: Promise.resolve({ id: RUN_ID }) },
    )
    expect(approveUnknownRes.status).toBe(403)
    expect(await approveUnknownRes.json()).toMatchObject({
      code: 'approval_requester_unknown',
      errorCode: 'data_exit.erasure.approval_requester_unknown',
    })
  })

  it('compares UUIDs case-insensitively, checks all session-bound markers and exact tenant match, and refuses API-key approvers before mutating expired runs', async () => {
    const { service, runs, em, now } = createServiceHarness({
      apiKeyRows: {
        [API_KEY_ID]: [
          {
            sessionUserId: null,
            sessionTokenHash: null,
            sessionToken: null,
            sessionSecretEncrypted: 'enc-secret',
            opencodeSessionId: null,
            createdBy: REQUESTER_USER_ID,
            tenantId: TENANT_ID,
          },
        ],
        [APPROVER_API_KEY_ID]: [
          {
            sessionUserId: null,
            sessionTokenHash: null,
            sessionToken: null,
            sessionSecretEncrypted: null,
            opencodeSessionId: null,
            createdBy: REQUESTER_USER_ID,
            tenantId: null,
          },
        ],
      },
    })

    // 1. session_secret_encrypted with null sessionUserId fails closed
    const target1 = { subjects: [{ kind: 'customers:person', id: PERSON_ID }] }
    const caller1 = {
      actorUserId: `api_key:${API_KEY_ID}`,
      isApiKey: true,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      via: 'api' as const,
    }
    const preview1 = await service.previewErasure(caller1, { mode: 'anonymize', target: target1 })
    const sub1 = await service.submitErasure(caller1, {
      mode: 'anonymize',
      target: target1,
      planHash: preview1.planHash,
      confirmationText: preview1.confirmationPhrase,
    })
    expect(runs.get(sub1.runId)?.requestedByUserId).toBeNull()

    // 2. Tenantless API key (tenant_id = null) fails closed for tenant-scoped erasure
    const target2 = { subjects: [{ kind: 'customers:person', id: PERSON_2_ID }] }
    const caller2 = {
      actorUserId: `api_key:${APPROVER_API_KEY_ID}`,
      isApiKey: true,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      via: 'api' as const,
    }
    const preview2 = await service.previewErasure(caller2, { mode: 'anonymize', target: target2 })
    const sub2 = await service.submitErasure(caller2, {
      mode: 'anonymize',
      target: target2,
      planHash: preview2.planHash,
      confirmationText: preview2.confirmationPhrase,
    })
    expect(runs.get(sub2.runId)?.requestedByUserId).toBeNull()

    // 3. Case-insensitive UUID comparison blocks uppercase self-approval & self-rejection
    const pendingRun = {
      id: RUN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      kind: 'subject_anonymize',
      erasurePolicy: 'strict',
      status: 'pending_approval',
      requestedByUserId: REQUESTER_USER_ID.toLowerCase(),
      approvalExpiresAt: new Date(now.getTime() + 60_000),
      subjectRequest: { subjects: [{ kind: 'customers:person', id: PERSON_ID }] },
      subjectKeys: [`subject:customers:person:${PERSON_ID}`],
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    } as unknown as DataExitRun
    runs.set(pendingRun.id, pendingRun)

    await expect(
      approveErasureRun(em, pendingRun.id, {
        approverUserId: REQUESTER_USER_ID.toUpperCase(),
        freshPlanDigest: 'digest',
        now,
      }),
    ).rejects.toMatchObject({ code: 'self_approval_forbidden' })

    await expect(
      rejectErasureRun(em, pendingRun.id, {
        rejectorUserId: REQUESTER_USER_ID.toUpperCase(),
        reasonCode: 'other',
        now,
      }),
    ).rejects.toMatchObject({ code: 'self_approval_forbidden' })

    // 4. API-key approver is rejected BEFORE mutating an expired run's status
    pendingRun.approvalExpiresAt = new Date(now.getTime() - 1000)
    await expect(
      approveErasureRun(em, pendingRun.id, {
        approverUserId: `API_KEY:${APPROVER_API_KEY_ID}`,
        freshPlanDigest: 'digest',
        now,
      }),
    ).rejects.toMatchObject({ code: 'api_key_approval_forbidden' })
    expect(pendingRun.status).toBe('pending_approval')
  })
})

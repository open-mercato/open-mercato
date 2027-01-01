import { asValue, createContainer } from 'awilix'
import { NextResponse } from 'next/server'
import * as i18n from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator, createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import * as apiContextMod from '../lib/apiContext'
import * as subjectServiceMod from '../lib/subjectErasureService'
import { POST as previewPost } from '../api/subjects/erasure/preview/route'
import { POST as batchPreviewPost } from '../api/subjects/erasure/batch/preview/route'
import { POST as batchSubmitPost } from '../api/subjects/erasure/batch/route'
import { buildSubjectPrivacyRegistry } from '../lib/subjectRegistry'
import { POST as submitPost } from '../api/subjects/erasure/route'
import { POST as approvePost } from '../api/runs/[id]/approve/route'
import { GET as certificateGet } from '../api/runs/[id]/certificate/route'
import { DataExitRun } from '../data/entities'
import { DataExitError } from '../lib/tableJsonExporter'

const tenantId = '00000000-0000-4000-8000-000000000001'
const orgId = '00000000-0000-4000-8000-000000000010'
const runId = '00000000-0000-4000-8000-000000000201'
const personId = '00000000-0000-4000-8000-000000000101'

describe('GDPR subject erasure API routes', () => {
  beforeEach(() => {
    jest.restoreAllMocks()
  })

  function mockCtx(overrides: Partial<{ sub: string }> = {}) {
    return {
      auth: { sub: overrides.sub ?? 'user-1', tenantId, orgId, isApiKey: false },
      container: {} as any,
      em: {} as any,
      rbac: {} as any,
      access: { tenantId, isSuperAdmin: false, allowedOrganizationIds: [orgId] },
      organizations: new Map(),
    } as any
  }

  it('POST /subjects/erasure/preview validates input, enforces scope, and returns preview payload', async () => {
    jest.spyOn(apiContextMod, 'resolveDataExitRequest').mockResolvedValue({ ok: true, ctx: mockCtx() })
    jest.spyOn(apiContextMod, 'authorizeErasureScope').mockResolvedValue({
      ok: true,
      scope: { tenantId, organizationId: orgId },
    })
    const previewMock = jest.fn().mockResolvedValue({
      previewId: '00000000-0000-4000-8000-000000000301',
      planHash: 'v1.abc.sig',
      planDigest: 'digest',
      expiresAt: '2026-12-11T12:15:00.000Z',
      mode: 'anonymize',
      hardDeletePolicy: 'strict',
      canApply: true,
      classes: [],
      totals: { deleted: 0, anonymized: 1, retained: 0, blockers: 0, filesToDelete: 0 },
      blockers: [],
      notCovered: [],
      subjectKeys: [`subject:customers:person:${personId}`],
      confirmationPhrase: 'ANONYMIZE 1 SUBJECT',
    })
    jest.spyOn(subjectServiceMod, 'createDataExitSubjectErasureService').mockReturnValue({
      previewErasure: previewMock,
    } as any)

    const res = await previewPost(
      new Request('http://localhost/api/data_exit/subjects/erasure/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          organizationId: orgId,
          mode: 'anonymize',
          target: { subjects: [{ kind: 'customers:person', id: personId }] },
        }),
      }),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.canApply).toBe(true)
    expect(body.confirmationPhrase).toBe('ANONYMIZE 1 SUBJECT')
    expect(previewMock).toHaveBeenCalledTimes(1)
  })

  it('localizes custom erasure validation field errors', async () => {
    jest.spyOn(apiContextMod, 'resolveDataExitRequest').mockResolvedValue({ ok: true, ctx: mockCtx() })
    const dict = {
      'data_exit.erasure.errors.targetRequired': 'Ein Subjekt oder eine bestätigte Kennung ist erforderlich.',
      'data_exit.erasure.errors.invalidTicketRef': 'Das Ticketformat ist ungültig.',
    }
    jest.spyOn(i18n, 'resolveTranslations').mockResolvedValue({
      locale: 'de',
      dict,
      t: createTranslator(dict),
      translate: createFallbackTranslator(dict),
    })

    const response = await submitPost(
      new Request('http://localhost/api/data_exit/subjects/erasure', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'anonymize',
          target: {},
          planHash: 'v1.tokenpayload.signature',
          confirmationText: 'ANONYMIZE 1 SUBJECT',
          ticketRef: 'invalid reference',
        }),
      }),
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      code: 'validation_failed',
      fieldErrors: {
        target: [dict['data_exit.erasure.errors.targetRequired']],
        ticketRef: [dict['data_exit.erasure.errors.invalidTicketRef']],
      },
    })
  })

  it('POST /subjects/erasure maps plan_stale (409), already_in_progress (409), blocked (422) and strips raw identifiers from guards', async () => {
    jest.spyOn(apiContextMod, 'resolveDataExitRequest').mockResolvedValue({ ok: true, ctx: mockCtx() })
    jest.spyOn(apiContextMod, 'authorizeErasureScope').mockResolvedValue({
      ok: true,
      scope: { tenantId, organizationId: orgId },
    })
    const guardSpy = jest.spyOn(apiContextMod, 'runDataExitGuards').mockResolvedValue({
      ok: true,
      payload: {},
      afterSuccess: async () => undefined,
    })

    const submitMock = jest
      .fn()
      .mockRejectedValueOnce(new DataExitError('plan_stale'))
      .mockRejectedValueOnce(new DataExitError('already_in_progress'))
      .mockRejectedValueOnce(
        new subjectServiceMod.ErasureBlockedError([
          { table: 'sales_orders', reason: 'legal_retention', classId: 'sales.orders', moduleId: 'sales', count: 1, canFallbackAnonymize: true },
        ]),
      )
      .mockResolvedValueOnce({
        runId,
        status: 'queued',
        approvalExpiresAt: null,
        progressJobId: null,
      })

    jest.spyOn(subjectServiceMod, 'createDataExitSubjectErasureService').mockReturnValue({
      submitErasure: submitMock,
    } as any)

    const makeReq = () =>
      new Request('http://localhost/api/data_exit/subjects/erasure', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          organizationId: orgId,
          mode: 'hard_delete',
          hardDeletePolicy: 'strict',
          target: {
            subjects: [{ kind: 'customers:person', id: personId }],
            verifiedIdentifiers: [{ kind: 'email', value: 'secret-pii@example.com' }],
          },
          planHash: 'v1.tokenpayload.signature',
          confirmationText: 'PERMANENTLY DELETE 1 SUBJECT',
          reasonCode: 'dsr_art17_request',
          ticketRef: 'DSR-100',
        }),
      })

    const resStale = await submitPost(makeReq())
    expect(resStale.status).toBe(409)
    expect((await resStale.json()).errorCode).toBe('data_exit.erasure.plan_stale')

    // Verify mutation guard payload never received raw email value
    const guardPayloadStr = JSON.stringify(guardSpy.mock.calls[0][2].payload)
    expect(guardPayloadStr).not.toContain('secret-pii@example.com')

    const resOverlap = await submitPost(makeReq())
    expect(resOverlap.status).toBe(409)
    expect((await resOverlap.json()).errorCode).toBe('data_exit.erasure.already_in_progress')

    const resBlocked = await submitPost(makeReq())
    expect(resBlocked.status).toBe(422)
    const blockedBody = await resBlocked.json()
    expect(blockedBody.errorCode).toBe('data_exit.erasure.blocked')
    expect(blockedBody.blockers).toHaveLength(1)

    const resOk = await submitPost(makeReq())
    expect(resOk.status).toBe(202)
    expect((await resOk.json()).runId).toBe(runId)
  })

  it.each([false, true])('returns 503 without creating or queueing erasure when policy lookup fails (batch: %s)', async (batch) => {
    const subject = { kind: 'customers:person', id: personId }
    const actor = { actorUserId: 'user-1', tenantId, organizationId: orgId, via: 'api' as const }
    const container = createContainer().register({
      moduleConfigService: asValue({ getRecord: jest.fn().mockRejectedValue(new Error('configuration unavailable')) }),
      em: asValue({}),
      customersPrivacyHandler: asValue({
        exportSubject: async () => ({ sections: [] }),
        eraseSubject: async () => ({ deleted: 0, anonymized: 0, retained: [], blockers: [], touched: [], filesToDelete: [] }),
      }),
    })
    const em = { fork: jest.fn() }
    const enqueue = jest.fn()
    const service = subjectServiceMod.createDataExitSubjectErasureService({
      container,
      em: em as any,
      enqueue,
      registry: buildSubjectPrivacyRegistry([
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
      ]),
    })
    const preview = batch
      ? await service.previewBatchErasure(actor, { mode: 'anonymize', subjects: [subject] })
      : await service.previewErasure(actor, { mode: 'anonymize', target: { subjects: [subject] } })

    jest.spyOn(apiContextMod, 'resolveDataExitRequest').mockResolvedValue({
      ok: true, ctx: { ...mockCtx(), container, em },
    })
    jest.spyOn(apiContextMod, 'authorizeErasureScope').mockResolvedValue({
      ok: true, scope: { tenantId, organizationId: orgId },
    })
    jest.spyOn(apiContextMod, 'runDataExitGuards').mockResolvedValue({
      ok: true, payload: {}, afterSuccess: async () => undefined,
    })
    jest.spyOn(subjectServiceMod, 'createDataExitSubjectErasureService').mockReturnValue(service)

    const submit = batch ? batchSubmitPost : submitPost
    const response = await submit(new Request('http://localhost/api/data_exit/subjects/erasure', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        organizationId: orgId,
        mode: 'anonymize',
        ...(batch ? { subjects: [subject] } : { target: { subjects: [subject] } }),
        planHash: preview.planHash,
        confirmationText: preview.confirmationPhrase,
      }),
    }))

    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: 'erasure_policy_unavailable' })
    expect(em.fork).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('POST /runs/[id]/approve enforces self-approval prohibition (403) and approval expiry (410)', async () => {
    jest.spyOn(apiContextMod, 'resolveDataExitRequest').mockResolvedValue({ ok: true, ctx: mockCtx() })
    jest.spyOn(apiContextMod, 'loadAccessibleRun').mockResolvedValue({
      id: runId,
      tenantId,
      organizationId: orgId,
      kind: 'subject_delete',
      erasurePolicy: 'strict',
      status: 'pending_approval',
    } as any)
    jest.spyOn(apiContextMod, 'hasScopeFeatures').mockResolvedValue(true)
    jest.spyOn(apiContextMod, 'runDataExitGuards').mockResolvedValue({
      ok: true,
      payload: {},
      afterSuccess: async () => undefined,
    })

    const approveMock = jest
      .fn()
      .mockRejectedValueOnce(new DataExitError('self_approval_forbidden'))
      .mockRejectedValueOnce(new DataExitError('approval_expired'))

    jest.spyOn(subjectServiceMod, 'createDataExitSubjectErasureService').mockReturnValue({
      approveErasure: approveMock,
    } as any)

    const makeReq = () =>
      new Request(`http://localhost/api/data_exit/runs/${runId}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          freshPlanHash: 'v1.approvertoken.sig',
          confirmationText: 'PERMANENTLY DELETE 1 SUBJECT',
        }),
      })

    const resSelf = await approvePost(makeReq(), { params: Promise.resolve({ id: runId }) })
    expect(resSelf.status).toBe(403)
    expect((await resSelf.json()).errorCode).toBe('data_exit.erasure.self_approval_forbidden')

    const resExpired = await approvePost(makeReq(), { params: Promise.resolve({ id: runId }) })
    expect(resExpired.status).toBe(410)
  })

  it('GET /runs/[id]/certificate returns 409 when incomplete, 410 when expired, and 200 with SHA-256 header when completed', async () => {
    jest.spyOn(apiContextMod, 'resolveDataExitRequest').mockResolvedValue({ ok: true, ctx: mockCtx() })
    const loadSpy = jest.spyOn(apiContextMod, 'loadAccessibleRun')

    // Incomplete -> 409
    loadSpy.mockResolvedValueOnce({ id: runId, kind: 'subject_anonymize', status: 'incomplete' } as any)
    const resIncomplete = await certificateGet(
      new Request(`http://localhost/api/data_exit/runs/${runId}/certificate`),
      { params: Promise.resolve({ id: runId }) },
    )
    expect(resIncomplete.status).toBe(409)

    // Expired -> 410
    loadSpy.mockResolvedValueOnce({
      id: runId,
      kind: 'subject_anonymize',
      status: 'completed',
      erasureReport: null,
      reportExpiresAt: new Date('2025-01-01T00:00:00.000Z'),
    } as any)
    const resExpired = await certificateGet(
      new Request(`http://localhost/api/data_exit/runs/${runId}/certificate`),
      { params: Promise.resolve({ id: runId }) },
    )
    expect(resExpired.status).toBe(410)

    // Completed & unexpired -> 200 + headers
    loadSpy.mockResolvedValueOnce({
      id: runId,
      kind: 'subject_anonymize',
      status: 'completed',
      reportExpiresAt: new Date('2030-01-01T00:00:00.000Z'),
      erasureReport: {
        schemaVersion: 1,
        runId,
        certificateSha256: 'deadbeef1234',
      },
    } as any)
    const resOk = await certificateGet(
      new Request(`http://localhost/api/data_exit/runs/${runId}/certificate`),
      { params: Promise.resolve({ id: runId }) },
    )
    expect(resOk.status).toBe(200)
    expect(resOk.headers.get('X-Certificate-SHA256')).toBe('deadbeef1234')
    expect(resOk.headers.get('Content-Disposition')).toContain(`erasure-certificate-${runId}.json`)
  })

<<<<<<< HEAD
=======
  it('rejects single, batch, and retry destructive API requests when coverage is unknown or preview is forged/stale', async () => {
    const subject = { kind: 'customers:person', id: personId }
    const actor = { actorUserId: 'user-1', tenantId, organizationId: orgId, via: 'api' as const }
    const em = { fork: jest.fn(), transactional: jest.fn() }
    const enqueue = jest.fn()
    const container = createContainer().register({
      em: asValue(em),
      moduleConfigService: asValue({ getRecord: async () => ({ value: false }) }),
      customersPrivacyHandler: asValue({
        exportSubject: async () => ({ sections: [] }),
        eraseSubject: async () => ({
          deleted: 0,
          anonymized: 0,
          retained: [],
          touched: [],
          filesToDelete: [],
        }),
      }),
    })

    const coveredCustomersModule = {
      id: 'customers',
      privacy: {
        dataClasses: [
          {
            id: 'customers.people',
            subjectKinds: ['customers:person'],
            tables: ['customer_entities', 'customer_people'],
            handler: 'customersPrivacyHandler',
            eraseMode: 'delete' as const,
            erasePhase: 'root' as const,
            capabilities: ['export', 'erase'] as Array<'export' | 'erase'>,
          },
        ],
      },
    }
    const cleanRegistry = buildSubjectPrivacyRegistry([coveredCustomersModule], undefined, {
      activeTables: [
        { tableName: 'customer_entities', moduleId: 'customers' },
        { tableName: 'customer_people', moduleId: 'customers' },
      ],
      requireOrmMetadata: true,
    })
    const uncoveredRegistry = buildSubjectPrivacyRegistry(
      [coveredCustomersModule, { id: 'fixture_uncovered' }],
      undefined,
      {
        activeTables: [
          { tableName: 'customer_entities', moduleId: 'customers' },
          { tableName: 'customer_people', moduleId: 'customers' },
          { tableName: 'fixture_uncovered_records', moduleId: 'fixture_uncovered' },
        ],
        requireOrmMetadata: true,
      },
    )

    const cleanService = subjectServiceMod.createDataExitSubjectErasureService({
      container,
      em: em as any,
      enqueue,
      registry: cleanRegistry,
      secret: 'api-coverage-test-secret',
    })
    const uncoveredService = subjectServiceMod.createDataExitSubjectErasureService({
      container,
      em: em as any,
      enqueue,
      registry: uncoveredRegistry,
      secret: 'api-coverage-test-secret',
    })

    const cleanPreview = await cleanService.previewErasure(actor, {
      mode: 'hard_delete',
      hardDeletePolicy: 'fallback_anonymize',
      target: { subjects: [subject] },
    })
    expect(cleanPreview.canApply).toBe(true)

    const blockedPreview = await uncoveredService.previewErasure(actor, {
      mode: 'hard_delete',
      hardDeletePolicy: 'fallback_anonymize',
      target: { subjects: [subject] },
    })
    expect(blockedPreview.canApply).toBe(false)
    expect(blockedPreview.blockers[0]).toMatchObject({
      moduleId: 'fixture_uncovered',
      table: 'fixture_uncovered_records',
      reason: 'coverage_unknown',
      canFallbackAnonymize: false,
    })

    jest.spyOn(apiContextMod, 'resolveDataExitRequest').mockResolvedValue({
      ok: true,
      ctx: { ...mockCtx(), container, em },
    })
    jest.spyOn(apiContextMod, 'authorizeErasureScope').mockResolvedValue({
      ok: true,
      scope: { tenantId, organizationId: orgId },
    })
    jest.spyOn(apiContextMod, 'runDataExitGuards').mockResolvedValue({
      ok: true,
      payload: {},
      afterSuccess: async () => undefined,
    })
    jest.spyOn(subjectServiceMod, 'createDataExitSubjectErasureService').mockReturnValue(uncoveredService)

    const makeSubmitReq = (planHash: string) =>
      new Request('http://localhost/api/data_exit/subjects/erasure', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          organizationId: orgId,
          mode: 'hard_delete',
          hardDeletePolicy: 'fallback_anonymize',
          target: { subjects: [subject] },
          planHash,
          confirmationText: blockedPreview.confirmationPhrase,
        }),
      })

    // 1. Blocked preview's own planHash -> 422 coverage_unknown
    const blockedRes = await submitPost(makeSubmitReq(blockedPreview.planHash))
    expect(blockedRes.status).toBe(422)
    expect(await blockedRes.json()).toMatchObject({
      errorCode: 'data_exit.erasure.blocked',
      blockers: [expect.objectContaining({ moduleId: 'fixture_uncovered', reason: 'coverage_unknown' })],
    })

    // 2. Stale clean preview planHash (issued before uncovered module was enabled) -> 409 plan_stale
    const staleRes = await submitPost(makeSubmitReq(cleanPreview.planHash))
    expect(staleRes.status).toBe(409)
    expect(await staleRes.json()).toMatchObject({ errorCode: 'data_exit.erasure.plan_stale' })

    // 3. Forged planHash -> 409 plan_stale
    const forgedRes = await submitPost(makeSubmitReq(`${cleanPreview.planHash}forged`))
    expect(forgedRes.status).toBe(409)
    expect(await forgedRes.json()).toMatchObject({ errorCode: 'data_exit.erasure.plan_stale' })

    // 4. Batch submit under unknown coverage -> 422 blocked (for blocked preview) & 409 plan_stale (for stale clean preview)
    const blockedBatchPreview = await uncoveredService.previewBatchErasure(actor, {
      mode: 'anonymize',
      subjects: [subject],
    })
    const cleanBatchPreview = await cleanService.previewBatchErasure(actor, {
      mode: 'anonymize',
      subjects: [subject],
    })
    const makeBatchReq = (planHash: string, confirmationText: string) =>
      new Request('http://localhost/api/data_exit/subjects/erasure/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          organizationId: orgId,
          mode: 'anonymize',
          subjects: [subject],
          planHash,
          confirmationText,
        }),
      })

    const batchBlockedRes = await batchSubmitPost(makeBatchReq(blockedBatchPreview.planHash, blockedBatchPreview.confirmationPhrase))
    expect(batchBlockedRes.status).toBe(422)
    expect(await batchBlockedRes.json()).toMatchObject({
      errorCode: 'data_exit.erasure.blocked',
      blockers: [expect.objectContaining({ moduleId: 'fixture_uncovered', reason: 'coverage_unknown' })],
    })

    const batchStaleRes = await batchSubmitPost(makeBatchReq(cleanBatchPreview.planHash, cleanBatchPreview.confirmationPhrase))
    expect(batchStaleRes.status).toBe(409)
    expect(await batchStaleRes.json()).toMatchObject({ errorCode: 'data_exit.erasure.plan_stale' })

    // 5. Retry incomplete erasure run while coverage is unknown -> 422 coverage_unknown
    jest.spyOn(apiContextMod, 'loadAccessibleRun').mockResolvedValue({
      id: runId,
      tenantId,
      organizationId: orgId,
      kind: 'subject_delete',
      erasurePolicy: 'strict',
      status: 'incomplete',
    } as any)
    jest.spyOn(apiContextMod, 'authorizeRunAction').mockResolvedValue(true)

    const retryRes = await retryPost(
      new Request(`http://localhost/api/data_exit/runs/${runId}/retry`, { method: 'POST' }),
      { params: Promise.resolve({ id: runId }) },
    )
    expect(retryRes.status).toBe(422)
    expect(await retryRes.json()).toMatchObject({
      errorCode: 'data_exit.erasure.blocked',
      blockers: [expect.objectContaining({ moduleId: 'fixture_uncovered', reason: 'coverage_unknown' })],
    })

    expect(em.transactional).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('returns a conflict without running after-success effects when an erasure retry overlaps', async () => {
    jest.spyOn(apiContextMod, 'resolveDataExitRequest').mockResolvedValue({ ok: true, ctx: mockCtx() })
    jest.spyOn(apiContextMod, 'loadAccessibleRun').mockResolvedValue(Object.assign(new DataExitRun(), {
      id: runId, tenantId, organizationId: orgId, kind: 'subject_delete' as const, status: 'failed' as const,
    }))
    jest.spyOn(apiContextMod, 'authorizeRunAction').mockResolvedValue(true)
    const afterSuccess = jest.fn()
    jest.spyOn(apiContextMod, 'runDataExitGuards').mockResolvedValue({ ok: true, afterSuccess })
    const service = subjectServiceMod.createDataExitSubjectErasureService(mockCtx())
    jest.spyOn(service, 'retryErasure').mockRejectedValue(new DataExitError('already_in_progress'))
    jest.spyOn(subjectServiceMod, 'createDataExitSubjectErasureService').mockReturnValue(service)

    const result = await retryPost(
      new Request(`http://localhost/api/data_exit/runs/${runId}/retry`, { method: 'POST' }),
      { params: Promise.resolve({ id: runId }) },
    )
    expect(result.status).toBe(409)
    expect(await result.json()).toMatchObject({ errorCode: 'data_exit.erasure.already_in_progress' })
    expect(afterSuccess).not.toHaveBeenCalled()
  })

>>>>>>> 79bad88cf7 (fix(enterprise): preserve queued workflows, recovery and admin settings (#14515) (#14518))
  it('maps unknown_subject_kind to HTTP 422 across preview, submit, batch preview, and batch submit routes', async () => {
    jest.spyOn(apiContextMod, 'resolveDataExitRequest').mockResolvedValue({ ok: true, ctx: mockCtx() })
    jest.spyOn(apiContextMod, 'authorizeErasureScope').mockResolvedValue({
      ok: true,
      scope: { tenantId, organizationId: orgId },
    })
    jest.spyOn(apiContextMod, 'runDataExitGuards').mockResolvedValue({
      ok: true,
      payload: {},
      afterSuccess: async () => undefined,
    })
    jest.spyOn(subjectServiceMod, 'createDataExitSubjectErasureService').mockReturnValue({
      previewErasure: jest.fn().mockRejectedValue(new DataExitError('unknown_subject_kind')),
      submitErasure: jest.fn().mockRejectedValue(new DataExitError('unknown_subject_kind')),
      previewBatchErasure: jest.fn().mockRejectedValue(new DataExitError('unknown_subject_kind')),
      submitBatchErasure: jest.fn().mockRejectedValue(new DataExitError('unknown_subject_kind')),
    } as any)

    const forged = { kind: 'sales:sales_order', id: personId }

    const resPreview = await previewPost(
      new Request('http://localhost/api/data_exit/subjects/erasure/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ organizationId: orgId, mode: 'anonymize', target: { subjects: [forged] } }),
      }),
    )
    expect(resPreview.status).toBe(422)
    await expect(resPreview.json()).resolves.toMatchObject({ code: 'unknown_subject_kind' })

    const resSubmit = await submitPost(
      new Request('http://localhost/api/data_exit/subjects/erasure', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          organizationId: orgId,
          mode: 'anonymize',
          target: { subjects: [forged] },
          planHash: 'v1.tokenpayload.signature',
          confirmationText: 'ANONYMIZE 1 SUBJECT',
        }),
      }),
    )
    expect(resSubmit.status).toBe(422)
    await expect(resSubmit.json()).resolves.toMatchObject({ code: 'unknown_subject_kind' })

    const resBatchPreview = await batchPreviewPost(
      new Request('http://localhost/api/data_exit/subjects/erasure/batch/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ organizationId: orgId, mode: 'anonymize', subjects: [forged] }),
      }),
    )
    expect(resBatchPreview.status).toBe(422)
    await expect(resBatchPreview.json()).resolves.toMatchObject({ code: 'unknown_subject_kind' })

    const resBatchSubmit = await batchSubmitPost(
      new Request('http://localhost/api/data_exit/subjects/erasure/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          organizationId: orgId,
          mode: 'anonymize',
          subjects: [forged],
          planHash: 'v1.tokenpayload.signature',
          confirmationText: 'ANONYMIZE 1 SUBJECT',
        }),
      }),
    )
    expect(resBatchSubmit.status).toBe(422)
    await expect(resBatchSubmit.json()).resolves.toMatchObject({ code: 'unknown_subject_kind' })
  })
})

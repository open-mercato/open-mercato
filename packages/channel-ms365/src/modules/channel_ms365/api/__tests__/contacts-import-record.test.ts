/** @jest-environment node */

import {
  COMPANY_ID,
  IMPORT_ID,
  JOB_ID,
  ORG,
  OTHER_USER,
  TENANT,
  USER,
  createContainer,
  createEm,
  createRbac,
  importRow,
  readJson,
  routeContext,
} from './harness'

const findContactImportMock = jest.fn()
const cancelQueuedContactImportMock = jest.fn()
const requestContactImportCancelMock = jest.fn()
const reconcileContactImportsMock = jest.fn()
const runRouteMutationGuardsMock = jest.fn()
const runAfterSuccessMock = jest.fn()
const reportErrorMock = jest.fn()
let container = createContainer({})

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: '22222222-2222-4222-8222-222222222222',
    filterIds: null,
    allowedIds: null,
    tenantId: '11111111-1111-4111-8111-111111111111',
  })),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string, fallback?: string) => fallback ?? key })),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
}))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => runRouteMutationGuardsMock(...args),
}))
jest.mock('../../lib/contact-import-store', () => ({
  ...jest.requireActual('../../lib/contact-import-store'),
  findContactImport: (...args: unknown[]) => findContactImportMock(...args),
  cancelQueuedContactImport: (...args: unknown[]) => cancelQueuedContactImportMock(...args),
  requestContactImportCancel: (...args: unknown[]) => requestContactImportCancelMock(...args),
}))
jest.mock('../../lib/contact-import-reconciliation', () => ({
  ...jest.requireActual('../../lib/contact-import-reconciliation'),
  reconcileContactImports: (...args: unknown[]) => reconcileContactImportsMock(...args),
}))

import { DELETE, GET, metadata } from '../contacts/imports/[id]/route'

const PERSON_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const completedRow = () =>
  importRow({
    status: 'completed',
    itemCount: 2,
    createdCount: 1,
    skippedCount: 1,
    completedAt: new Date('2026-12-02T10:05:00.000Z'),
    resultItems: [
      { index: 0, contactId: 'c-1', outcome: 'created', personEntityId: PERSON_ID, companyEntityId: COMPANY_ID, companyOutcome: 'linked' },
      { index: 1, contactId: 'c-2', outcome: 'skipped_existing', code: 'possible_duplicate' },
    ],
  })

function createProgressService(job: Record<string, unknown> | null = { status: 'running', cancelRequestedAt: null }) {
  return {
    getJob: jest.fn(async () => job),
    cancelJob: jest.fn(async () => ({})),
    markCancelled: jest.fn(async () => ({})),
  }
}

function setup(options: { features?: string[]; progressService?: ReturnType<typeof createProgressService> | null } = {}) {
  const em = createEm()
  const progressService = options.progressService === undefined ? createProgressService() : options.progressService
  const services: Record<string, unknown> = {
    em,
    rbacService: createRbac(options.features ?? ['channel_ms365.contacts.import']),
  }
  if (progressService) services.progressService = progressService
  container = createContainer(services)
  return { em, progressService }
}

function request(method: 'GET' | 'DELETE'): Request {
  return new Request(`http://localhost/api/channel_ms365/contacts/imports/${IMPORT_ID}`, { method })
}

const idContext = (auth?: Record<string, unknown>) => routeContext({ params: { id: IMPORT_ID }, ...(auth ? { auth } : {}) })
const adminAuth = { sub: OTHER_USER, tenantId: TENANT, orgId: ORG }

describe('GET /api/channel_ms365/contacts/imports/:id', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('requires the contacts import feature for both methods', () => {
    expect(metadata).toEqual({
      GET: { requireAuth: true, requireFeatures: ['channel_ms365.contacts.import'] },
      DELETE: { requireAuth: true, requireFeatures: ['channel_ms365.contacts.import'] },
    })
  })

  it('returns the full record to its owner', async () => {
    setup()
    findContactImportMock.mockResolvedValue(completedRow())
    const response = await GET(request('GET'), idContext())
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await readJson(response)).toEqual({
      id: IMPORT_ID,
      status: 'completed',
      effectiveStatus: 'completed',
      itemCount: 2,
      createdCount: 1,
      skippedCount: 1,
      failedCount: 0,
      errorCode: null,
      progressJobId: JOB_ID,
      createdAt: '2026-12-02T10:00:00.000Z',
      completedAt: '2026-12-02T10:05:00.000Z',
      results: completedRow().resultItems,
    })
    expect(findContactImportMock).toHaveBeenCalledWith(expect.anything(), {
      tenantId: TENANT,
      organizationId: ORG,
      importId: IMPORT_ID,
    })
  })

  it('answers 404 for another user without channel_ms365.configure', async () => {
    setup()
    findContactImportMock.mockResolvedValue(completedRow())
    const response = await GET(request('GET'), idContext(adminAuth))
    expect(response.status).toBe(404)
    expect(await readJson(response)).toMatchObject({ code: 'import_not_found' })
  })

  it('strips contact and record ids for an admin without customers.people.view', async () => {
    setup({ features: ['channel_ms365.contacts.import', 'channel_ms365.configure'] })
    findContactImportMock.mockResolvedValue(completedRow())
    const body = await readJson(await GET(request('GET'), idContext(adminAuth)))
    expect(body.results).toEqual([
      { index: 0, outcome: 'created', companyOutcome: 'linked' },
      { index: 1, outcome: 'skipped_existing', code: 'possible_duplicate' },
    ])
    expect(body).toMatchObject({ createdCount: 1, skippedCount: 1 })
  })

  it('keeps record ids but strips contact ids for an admin with customers.people.view', async () => {
    setup({ features: ['channel_ms365.contacts.import', 'channel_ms365.configure', 'customers.people.view'] })
    findContactImportMock.mockResolvedValue(completedRow())
    const body = await readJson(await GET(request('GET'), idContext(adminAuth)))
    expect(body.results).toEqual([
      { index: 0, outcome: 'created', personEntityId: PERSON_ID, companyEntityId: COMPANY_ID, companyOutcome: 'linked' },
      { index: 1, outcome: 'skipped_existing', code: 'possible_duplicate' },
    ])
  })

  it('answers 404 for a missing row and for a malformed id', async () => {
    setup()
    findContactImportMock.mockResolvedValue(null)
    expect((await GET(request('GET'), idContext())).status).toBe(404)
    const malformed = await GET(request('GET'), routeContext({ params: { id: 'not-a-uuid' } }))
    expect(malformed.status).toBe(404)
  })

  it('reports a stale running row as failed through effectiveStatus', async () => {
    setup()
    findContactImportMock.mockResolvedValue(importRow({ status: 'running', updatedAt: new Date(Date.now() - 6 * 60 * 1000) }))
    const body = await readJson(await GET(request('GET'), idContext()))
    expect(body).toMatchObject({ status: 'running', effectiveStatus: 'failed', errorCode: 'abandoned' })
  })

  it('reports a queued row whose job was cancelled from the top bar as cancelled', async () => {
    setup({ progressService: createProgressService({ status: 'cancelled', cancelRequestedAt: new Date() }) })
    findContactImportMock.mockResolvedValue(importRow({ status: 'queued' }))
    const body = await readJson(await GET(request('GET'), idContext()))
    expect(body).toMatchObject({ status: 'queued', effectiveStatus: 'cancelled', errorCode: null })
  })
})

describe('DELETE /api/channel_ms365/contacts/imports/:id', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    runRouteMutationGuardsMock.mockResolvedValue({ ok: true, runAfterSuccess: runAfterSuccessMock })
    reconcileContactImportsMock.mockResolvedValue({ failed: [], cancelled: [] })
  })

  it('cancels a queued import and closes its job', async () => {
    const { em, progressService } = setup()
    findContactImportMock
      .mockResolvedValueOnce(importRow({ status: 'queued' }))
      .mockResolvedValueOnce(importRow({ status: 'queued' }))
      .mockResolvedValueOnce(importRow({ status: 'cancelled' }))
    cancelQueuedContactImportMock.mockResolvedValue({ cancelled: true, progressJobId: JOB_ID })
    const response = await DELETE(request('DELETE'), idContext())
    expect(response.status).toBe(200)
    expect(await readJson(response)).toEqual({ id: IMPORT_ID, status: 'cancelled', effectiveStatus: 'cancelled' })
    expect(runRouteMutationGuardsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          resourceKind: 'channel_ms365.contact_import',
          resourceId: IMPORT_ID,
          operation: 'update',
        }),
      }),
    )
    expect(reconcileContactImportsMock).toHaveBeenCalledWith(em, {
      scope: { tenantId: TENANT, organizationId: ORG },
      userId: USER,
      progressService,
    })
    expect(cancelQueuedContactImportMock).toHaveBeenCalledWith(em, { tenantId: TENANT, organizationId: ORG, importId: IMPORT_ID })
    expect(progressService!.markCancelled).toHaveBeenCalledWith(JOB_ID, { tenantId: TENANT, organizationId: ORG, userId: USER })
    expect(requestContactImportCancelMock).not.toHaveBeenCalled()
    expect(runAfterSuccessMock).toHaveBeenCalledWith(IMPORT_ID)
  })

  it('falls through to the running branch when the worker took the lease first', async () => {
    const { progressService } = setup()
    findContactImportMock
      .mockResolvedValueOnce(importRow({ status: 'queued' }))
      .mockResolvedValueOnce(importRow({ status: 'queued' }))
      .mockResolvedValueOnce(importRow({ status: 'running' }))
      .mockResolvedValueOnce(importRow({ status: 'running', cancelRequestedAt: new Date() }))
    cancelQueuedContactImportMock.mockResolvedValue({ cancelled: false, progressJobId: null })
    requestContactImportCancelMock.mockResolvedValue(true)
    const body = await readJson(await DELETE(request('DELETE'), idContext()))
    expect(body).toEqual({ id: IMPORT_ID, status: 'running', effectiveStatus: 'running' })
    expect(progressService!.markCancelled).not.toHaveBeenCalled()
    expect(requestContactImportCancelMock).toHaveBeenCalled()
    expect(progressService!.cancelJob).toHaveBeenCalledWith(JOB_ID, { tenantId: TENANT, organizationId: ORG, userId: USER })
  })

  it('asks a running import to stop and cancels its progress job', async () => {
    const { progressService } = setup()
    findContactImportMock
      .mockResolvedValueOnce(importRow({ status: 'running' }))
      .mockResolvedValueOnce(importRow({ status: 'running' }))
      .mockResolvedValueOnce(importRow({ status: 'running', cancelRequestedAt: new Date() }))
    requestContactImportCancelMock.mockResolvedValue(true)
    const response = await DELETE(request('DELETE'), idContext())
    expect(response.status).toBe(200)
    expect(cancelQueuedContactImportMock).not.toHaveBeenCalled()
    expect(progressService!.getJob).toHaveBeenCalledWith(JOB_ID, expect.objectContaining({ userId: USER }))
    expect(progressService!.cancelJob).toHaveBeenCalledWith(JOB_ID, { tenantId: TENANT, organizationId: ORG, userId: USER })
  })

  it('skips cancelJob when the progress job no longer exists', async () => {
    const { progressService } = setup({ progressService: createProgressService(null) })
    findContactImportMock.mockResolvedValue(importRow({ status: 'running' }))
    requestContactImportCancelMock.mockResolvedValue(true)
    const response = await DELETE(request('DELETE'), idContext())
    expect(response.status).toBe(200)
    expect(progressService!.cancelJob).not.toHaveBeenCalled()
  })

  it('still answers 200 when cancelJob fails, reporting the error', async () => {
    const { progressService } = setup()
    progressService!.cancelJob.mockRejectedValue(new Error('gone'))
    findContactImportMock.mockResolvedValue(importRow({ status: 'running' }))
    requestContactImportCancelMock.mockResolvedValue(true)
    const response = await DELETE(request('DELETE'), idContext())
    expect(response.status).toBe(200)
    expect(reportErrorMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ code: 'channel_ms365.contacts_progress_cancel_failed' }),
    )
  })

  it('returns a terminal import unchanged', async () => {
    const { progressService } = setup()
    findContactImportMock.mockResolvedValue(completedRow())
    const body = await readJson(await DELETE(request('DELETE'), idContext()))
    expect(body).toEqual({ id: IMPORT_ID, status: 'completed', effectiveStatus: 'completed' })
    expect(cancelQueuedContactImportMock).not.toHaveBeenCalled()
    expect(requestContactImportCancelMock).not.toHaveBeenCalled()
    expect(progressService!.cancelJob).not.toHaveBeenCalled()
  })

  it('answers 404 to another user without channel_ms365.configure', async () => {
    setup()
    findContactImportMock.mockResolvedValue(importRow({ status: 'queued' }))
    const response = await DELETE(request('DELETE'), idContext(adminAuth))
    expect(response.status).toBe(404)
    expect(runRouteMutationGuardsMock).not.toHaveBeenCalled()
    expect(cancelQueuedContactImportMock).not.toHaveBeenCalled()
  })

  it('lets an admin with channel_ms365.configure cancel another user\'s import', async () => {
    const { progressService } = setup({ features: ['channel_ms365.contacts.import', 'channel_ms365.configure'] })
    findContactImportMock
      .mockResolvedValueOnce(importRow({ status: 'queued' }))
      .mockResolvedValueOnce(importRow({ status: 'queued' }))
      .mockResolvedValueOnce(importRow({ status: 'cancelled' }))
    cancelQueuedContactImportMock.mockResolvedValue({ cancelled: true, progressJobId: JOB_ID })
    const response = await DELETE(request('DELETE'), idContext(adminAuth))
    expect(response.status).toBe(200)
    expect(reconcileContactImportsMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ userId: OTHER_USER }))
    expect(progressService!.markCancelled).toHaveBeenCalledWith(JOB_ID, { tenantId: TENANT, organizationId: ORG, userId: USER })
  })

  it('returns the guard rejection without cancelling', async () => {
    setup()
    findContactImportMock.mockResolvedValue(importRow({ status: 'queued' }))
    runRouteMutationGuardsMock.mockResolvedValue({
      ok: false,
      errorStatus: 423,
      errorBody: { error: 'Locked' },
      response: Response.json({ error: 'Locked' }, { status: 423 }),
    })
    const response = await DELETE(request('DELETE'), idContext())
    expect(response.status).toBe(423)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(reconcileContactImportsMock).not.toHaveBeenCalled()
    expect(cancelQueuedContactImportMock).not.toHaveBeenCalled()
  })
})

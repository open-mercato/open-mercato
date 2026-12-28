/** @jest-environment node */
import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScope = jest.fn()
const mockExecute = jest.fn()
const mockRunMutationGuards = jest.fn()
const mockQuery = jest.fn()
const mockCreateJob = jest.fn()
const mockFailJob = jest.fn()
const mockEnqueue = jest.fn()
let mockProgressServiceAvailable = true

const mockProgressService = {
  createJob: (...args: unknown[]) => mockCreateJob(...args),
  failJob: (...args: unknown[]) => mockFailJob(...args),
}

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'commandBus') return { execute: mockExecute }
    if (token === 'queryEngine') return { query: mockQuery }
    if (token === 'progressService') {
      if (!mockProgressServiceAvailable) throw new Error('progressService unavailable')
      return mockProgressService
    }
    return undefined
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((req: Request) => mockGetAuthFromRequest(req)),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn((args: unknown) => mockResolveOrganizationScope(args)),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string, fallback?: string) => fallback ?? key })),
}))

jest.mock('@open-mercato/shared/lib/crud/mutation-guard-store', () => ({
  getAllMutationGuardInstances: jest.fn(() => []),
}))

jest.mock('@open-mercato/shared/lib/crud/mutation-guard-registry', () => ({
  bridgeLegacyGuard: jest.fn(() => null),
  runMutationGuards: jest.fn((...args: unknown[]) => mockRunMutationGuards(...args)),
}))

jest.mock('@open-mercato/queue', () => ({
  createModuleQueue: jest.fn(() => ({ enqueue: (...args: unknown[]) => mockEnqueue(...args) })),
}))

type RouteModule = typeof import('../route')
let postHandler: RouteModule['POST']

beforeAll(async () => {
  postHandler = (await import('../route')).POST
})

const SUPPLIER_ID = '11111111-1111-4111-8111-111111111111'
const PATCHED_SUPPLIER_ID = '22222222-2222-4222-8222-222222222222'
const PROGRESS_JOB_ID = '33333333-3333-4333-8333-333333333333'

const buildFeatures = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    type: 'Feature',
    properties: { name: `Plot ${index + 1}` },
    geometry: { type: 'Point', coordinates: [1 + index * 0.001, 2] },
  }))

const buildRequest = (overrides?: Record<string, unknown>, features?: unknown[]) =>
  new Request('http://localhost/api/eudr/plots/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      supplierEntityId: SUPPLIER_ID,
      defaultCountry: 'PL',
      featureCollection: {
        type: 'FeatureCollection',
        features: features ?? [
          { type: 'Feature', properties: { name: 'Blocked plot' }, geometry: { type: 'Point', coordinates: [1, 2] } },
          { type: 'Feature', properties: { name: 'Imported plot' }, geometry: { type: 'Point', coordinates: [3, 4] } },
        ],
      },
      ...overrides,
    }),
  })

/**
 * This route is a batch endpoint, and the coverage guard exempts it from the
 * interceptor-mapping contract (`ROUTES_WITH_BATCH_ITEM_ERROR_HANDLING` in
 * `packages/core/src/__tests__/command-interceptor-http-coverage.test.ts`). These
 * cases pin what its synchronous path does instead (per-item interceptor block stays
 * an item failure and the rest proceeds), plus the background-job queueing behavior
 * for explicit async requests without completion callbacks.
 */
describe('eudr plots import route — interceptor rejections inside the batch', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockProgressServiceAvailable = true
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      features: ['eudr.plots.manage'],
    })
    mockResolveOrganizationScope.mockResolvedValue({ tenantId: 'tenant-1', selectedId: 'org-1', filterIds: ['org-1'] })
    mockRunMutationGuards.mockResolvedValue({ ok: true, afterSuccessCallbacks: [] })
    mockQuery.mockResolvedValue({ items: [] })
    mockExecute.mockResolvedValue({ result: { entityId: 'plot-ok' } })
    mockCreateJob.mockResolvedValue({ id: PROGRESS_JOB_ID })
    mockFailJob.mockResolvedValue({ status: 'failed' })
    mockEnqueue.mockResolvedValue('queued-job-1')
  })

  it('keeps a status-carrying interceptor rejection as a per-item failure and imports the rest', async () => {
    mockExecute
      .mockRejectedValueOnce(
        new CommandInterceptorError('Plot blocked by compliance', {
          status: 422,
          body: { error: 'Plot blocked by compliance', missingFields: ['producerName'] },
        }),
      )
      .mockResolvedValueOnce({ result: { entityId: 'plot-ok' } })

    const response = await postHandler(buildRequest())

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      created: 1,
      failed: [{ index: 0, name: 'Blocked plot', errorKey: 'eudr.errors.plot_import_failed' }],
    })
    expect(mockExecute).toHaveBeenCalledTimes(2)
  })

  it('treats a statusless interceptor rejection the same way', async () => {
    mockExecute
      .mockRejectedValueOnce(new CommandInterceptorError('Blocked without a status'))
      .mockResolvedValueOnce({ result: { entityId: 'plot-ok' } })

    const response = await postHandler(buildRequest())

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      created: 1,
      failed: [{ index: 0, name: 'Blocked plot', errorKey: 'eudr.errors.plot_import_failed' }],
    })
  })

  it('answers with the route-level generic 500 when the failure happens outside the per-item loop', async () => {
    mockRunMutationGuards.mockRejectedValueOnce(new Error('guard exploded'))

    const response = await postHandler(buildRequest())

    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: 'Failed to import plots' })
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('returns 200 immediately for an empty FeatureCollection without creating a job', async () => {
    const response = await postHandler(buildRequest({ async: true }, []))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ created: 0, failed: [] })
    expect(mockCreateJob).not.toHaveBeenCalled()
    expect(mockEnqueue).not.toHaveBeenCalled()
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('queues small collections when async=true and applies guard-modified payload', async () => {
    mockRunMutationGuards.mockResolvedValueOnce({
      ok: true,
      modifiedPayload: { supplierEntityId: PATCHED_SUPPLIER_ID, defaultCountry: 'DE' },
      afterSuccessCallbacks: [],
    })

    const response = await postHandler(buildRequest({ async: true }))

    expect(response.status).toBe(202)
    await expect(response.json()).resolves.toEqual({
      ok: true,
      progressJobId: PROGRESS_JOB_ID,
      message: 'Plot import started in the background.',
    })
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockCreateJob).toHaveBeenCalledWith(
      expect.objectContaining({
        jobType: 'eudr.plots.import',
        totalCount: 2,
        cancellable: true,
      }),
      { tenantId: 'tenant-1', organizationId: 'org-1', userId: 'user-1' },
    )
    expect(mockEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        progressJobId: PROGRESS_JOB_ID,
        supplierEntityId: PATCHED_SUPPLIER_ID,
        defaultCountry: 'DE',
        scope: { tenantId: 'tenant-1', organizationId: 'org-1', userId: 'user-1' },
      }),
      expect.objectContaining({ jobType: 'eudr:plot-import' }),
    )
  })

  it.each([{}, { async: false }])('preserves the large batch response for %j', async (options) => {
    const response = await postHandler(buildRequest(options, buildFeatures(26)))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ created: 26, failed: [] })
    expect(mockCreateJob).not.toHaveBeenCalled()
    expect(mockExecute).toHaveBeenCalledTimes(26)
  })

  it('completes request-bound guards only for successful creates even when async is requested', async () => {
    const afterSuccess = jest.fn()
    mockRunMutationGuards.mockResolvedValueOnce({
      ok: true,
      afterSuccessCallbacks: [{ guard: { afterSuccess }, metadata: { revision: 1 } }],
    })
    mockExecute.mockRejectedValueOnce(new Error('blocked'))

    const response = await postHandler(buildRequest({ async: true }))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ created: 1, failed: [{ index: 0 }] })
    expect(mockCreateJob).not.toHaveBeenCalled()
    expect(afterSuccess).toHaveBeenCalledTimes(1)
    expect(afterSuccess).toHaveBeenCalledWith(expect.objectContaining({
      resourceId: 'plot-ok', organizationId: 'org-1', tenantId: 'tenant-1', metadata: { revision: 1 },
    }))
  })

  it('returns 503 when async import requires progressService but it is unavailable', async () => {
    mockProgressServiceAvailable = false

    const response = await postHandler(buildRequest({ async: true }))

    expect(response.status).toBe(503)
    expect(mockRunMutationGuards).not.toHaveBeenCalled()
    expect(mockCreateJob).not.toHaveBeenCalled()
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('does not create a progress job when a mutation guard blocks an async import', async () => {
    mockRunMutationGuards.mockResolvedValueOnce({
      ok: false,
      errorStatus: 422,
      errorBody: { error: 'Blocked by policy' },
      afterSuccessCallbacks: [],
    })

    const response = await postHandler(buildRequest({ async: true }))

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toEqual({ error: 'Blocked by policy' })
    expect(mockCreateJob).not.toHaveBeenCalled()
    expect(mockEnqueue).not.toHaveBeenCalled()
  })

  it('returns 500 and marks the progress job failed when enqueueing fails', async () => {
    mockEnqueue.mockRejectedValueOnce(new Error('queue unavailable'))

    const response = await postHandler(buildRequest({ async: true }))

    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({
      ok: false,
      progressJobId: PROGRESS_JOB_ID,
      error: 'Could not queue the plot import job. Please try again.',
      message: 'Could not queue the plot import job. Please try again.',
    })
    expect(mockFailJob).toHaveBeenCalledWith(
      PROGRESS_JOB_ID,
      expect.objectContaining({ nonRestartable: true, onlyFromPending: true }),
      expect.anything(),
    )
  })
})

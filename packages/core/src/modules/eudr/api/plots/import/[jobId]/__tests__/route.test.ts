/** @jest-environment node */
const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScope = jest.fn()
const mockGetJob = jest.fn()
const mockReportError = jest.fn()
const mockLoggerError = jest.fn()
const mockLoggerWarn = jest.fn()
let mockProgressServiceAvailable = true

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: (...args: unknown[]) => mockLoggerWarn(...args),
    error: (...args: unknown[]) => mockLoggerError(...args),
    child: function child() { return this },
  }),
}))

jest.mock('@open-mercato/queue', () => ({
  createModuleQueue: jest.fn(() => ({ enqueue: jest.fn() })),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'progressService') {
        if (!mockProgressServiceAvailable) throw new Error('missing')
        return { getJob: (...args: unknown[]) => mockGetJob(...args) }
      }
      return undefined
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScope(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string) => key })),
}))

import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { GET } from '../route'

const JOB_ID = '55555555-5555-4555-8555-555555555555'
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG_ID = '33333333-3333-4333-8333-333333333333'

const req = () => new Request(`http://localhost/api/eudr/plots/import/${JOB_ID}`)

describe('GET /api/eudr/plots/import/[jobId]', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockProgressServiceAvailable = true
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: TENANT_ID,
      orgId: ORG_ID,
      features: ['eudr.plots.manage'],
    })
    mockResolveOrganizationScope.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: ORG_ID,
      filterIds: [ORG_ID],
    })
    mockGetJob.mockResolvedValue({
      id: JOB_ID,
      jobType: 'eudr.plots.import',
      status: 'completed',
      processedCount: 2,
      totalCount: 2,
      resultSummary: { created: 2, failed: [] },
      meta: { source: 'internal', lastCompletedIndex: 1, checkpointSummary: { created: 2, failed: [] } },
      errorMessage: null,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
  })

  it('returns 401 when unauthenticated', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce(null)
    const res = await GET(req(), { params: { jobId: JOB_ID } })
    expect(res.status).toBe(401)
  })

  it('returns 400 when organization context is missing', async () => {
    mockResolveOrganizationScope.mockResolvedValueOnce({ tenantId: TENANT_ID, selectedId: null, filterIds: null })
    mockGetAuthFromRequest.mockResolvedValueOnce({ sub: 'user-1', tenantId: TENANT_ID, orgId: null })
    const res = await GET(req(), { params: { jobId: JOB_ID } })
    expect(res.status).toBe(400)
  })

  it('returns 404 for a malformed jobId', async () => {
    const res = await GET(req(), { params: { jobId: 'not-a-uuid' } })
    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toEqual({ error: 'eudr.errors.plot_import_job_not_found' })
    expect(mockGetJob).not.toHaveBeenCalled()
  })

  it('returns 503 when progressService is unavailable', async () => {
    mockProgressServiceAvailable = false
    const res = await GET(req(), { params: { jobId: JOB_ID } })
    expect(res.status).toBe(503)
  })

  it('returns 404 for missing, foreign-org, or non-EUDR jobs', async () => {
    mockGetJob.mockResolvedValueOnce(null)
    const missing = await GET(req(), { params: { jobId: JOB_ID } })
    expect(missing.status).toBe(404)
    await expect(missing.json()).resolves.toEqual({ error: 'eudr.errors.plot_import_job_not_found' })

    mockGetJob.mockResolvedValueOnce({
      id: JOB_ID,
      jobType: 'catalog.products.bulk_create',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect((await GET(req(), { params: { jobId: JOB_ID } })).status).toBe(404)

    mockGetJob.mockResolvedValueOnce({
      id: JOB_ID,
      jobType: 'eudr.plots.import',
      tenantId: TENANT_ID,
      organizationId: OTHER_ORG_ID,
    })
    expect((await GET(req(), { params: { jobId: JOB_ID } })).status).toBe(404)
  })

  it('returns sanitized job status for matching EUDR import job', async () => {
    const res = await GET(req(), { params: { jobId: JOB_ID } })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({
      id: JOB_ID,
      status: 'completed',
      processedCount: 2,
      totalCount: 2,
      resultSummary: { created: 2, failed: [] },
      meta: { checkpointSummary: { created: 2, failed: [] } },
      errorMessage: null,
    })
  })

  it('masks raw worker errorMessage on failed jobs with a fixed translated message', async () => {
    const marker = 'INTERNAL_MARKER_EUDR_JOB_13957_postgres_table'
    mockGetJob.mockResolvedValueOnce({
      id: JOB_ID,
      jobType: 'eudr.plots.import',
      status: 'failed',
      processedCount: 0,
      totalCount: 2,
      resultSummary: null,
      meta: { source: 'eudr.plots.import' },
      errorMessage: `database error: ${marker}`,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })

    const res = await GET(req(), { params: { jobId: JOB_ID } })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.errorMessage).toBe('eudr.plots.import.error')
    expect(JSON.stringify(body)).not.toContain(marker)
  })

  it.each([
    ['uncertain', 'eudr.plots.import.enqueueOutcomeUncertain'],
    ['failed', 'eudr.plots.import.enqueueFailed'],
  ] as const)('returns the fixed translated message for enqueueOutcome=%s without leaking raw text', async (enqueueOutcome, expectedKey) => {
    const marker = `INTERNAL_MARKER_EUDR_ENQUEUE_${enqueueOutcome}_13957`
    mockGetJob.mockResolvedValueOnce({
      id: JOB_ID,
      jobType: 'eudr.plots.import',
      status: 'failed',
      processedCount: 0,
      totalCount: 2,
      resultSummary: null,
      meta: { enqueueOutcome },
      errorMessage: `raw queue broker address ${marker}`,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })

    const res = await GET(req(), { params: { jobId: JOB_ID } })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.errorMessage).toBe(expectedKey)
    expect(JSON.stringify(body)).not.toContain(marker)
  })

  it('masks unexpected thrown errors with 500 while logging and reporting to telemetry', async () => {
    const marker = 'INTERNAL_MARKER_EUDR_THROW_13957_internal_ip'
    const unexpectedError = new Error(`connection refused: ${marker}`)
    mockGetJob.mockRejectedValueOnce(unexpectedError)

    const res = await GET(req(), { params: { jobId: JOB_ID } })
    const body = await res.json()

    expect(res.status).toBe(500)
    expect(body).toEqual({ error: 'eudr.plots.import.error' })
    expect(JSON.stringify(body)).not.toContain(marker)
    expect(mockLoggerError).toHaveBeenCalledWith('Failed to load EUDR plot import job status', { err: unexpectedError })
    expect(mockReportError).toHaveBeenCalledWith(unexpectedError, {
      module: 'eudr',
      code: 'eudr.plot_import_status_failed',
    })
  })

  it('preserves CrudHttpError status and headers such as EncryptionUnavailableError 503', async () => {
    mockGetJob.mockRejectedValueOnce(new EncryptionUnavailableError({ retryAfterSeconds: 7 }))

    const res = await GET(req(), { params: { jobId: JOB_ID } })

    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('7')
    await expect(res.json()).resolves.toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('masks raw errorMessage even when job status is not failed', async () => {
    const marker = 'INTERNAL_MARKER_EUDR_NONFAILED_13957'
    mockGetJob.mockResolvedValueOnce({
      id: JOB_ID,
      jobType: 'eudr.plots.import',
      status: 'cancelled',
      processedCount: 1,
      totalCount: 2,
      resultSummary: null,
      meta: null,
      errorMessage: `stale error: ${marker}`,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })

    const res = await GET(req(), { params: { jobId: JOB_ID } })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.errorMessage).toBe('eudr.plots.import.error')
    expect(JSON.stringify(body)).not.toContain(marker)
  })

  it('returns 403 when home org A is outside a role limited to org B with no organization selected (#13898)', async () => {
    mockResolveOrganizationScope.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [OTHER_ORG_ID],
      allowedIds: [OTHER_ORG_ID],
    })

    const res = await GET(req(), { params: { jobId: JOB_ID } })
    expect(res.status).toBe(403)
    expect(mockGetJob).not.toHaveBeenCalled()
  })
})

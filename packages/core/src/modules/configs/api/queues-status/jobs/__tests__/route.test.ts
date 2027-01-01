/** @jest-environment node */

const authState: { auth: { sub: string; tenantId: string | null; orgId: string | null; isSuperAdmin?: boolean } | null } = {
  auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
}

const accessLogService = { log: jest.fn(async () => undefined) }
const resolveAuthorizedOrganizationIdForRequest = jest.fn(async () => 'org-1' as string | null)
const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'accessLogService') return accessLogService
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => authState.auth),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) =>
    resolveAuthorizedOrganizationIdForRequest(...args),
}))

const inspectRecentJobs = jest.fn(async () => ({ jobs: [], crossTenant: false }))
jest.mock('../../../../lib/queue-job-inspector', () => ({
  inspectRecentJobs: (...args: unknown[]) => inspectRecentJobs(...args),
}))

const listRegisteredQueues = jest.fn(() => [{ queue: 'my-queue', workerIds: [], concurrency: null }])
jest.mock('../../../../lib/queue-status-registry', () => ({
  listRegisteredQueues: () => listRegisteredQueues(),
}))

const reportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError }),
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { GET } from '../route'
import { QueueIntrospectionUnavailableError } from '@open-mercato/queue'
import { QUEUE_STATUS_ERROR_CODES } from '../../../../lib/queue-status-telemetry'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'

beforeEach(() => {
  jest.clearAllMocks()
  authState.auth = { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' }
  resolveAuthorizedOrganizationIdForRequest.mockResolvedValue('org-1')
  listRegisteredQueues.mockReturnValue([{ queue: 'my-queue', workerIds: [], concurrency: null }])
  inspectRecentJobs.mockResolvedValue({ jobs: [], crossTenant: false })
})

function request(query: string) {
  return new Request(`http://localhost/api/configs/queues-status/jobs?${query}`)
}

describe('GET /api/configs/queues-status/jobs (Tier 2)', () => {
  it('answers 503 with Retry-After when the access log cannot be sealed, and returns no payloads', async () => {
    inspectRecentJobs.mockRejectedValueOnce(new EncryptionUnavailableError({ retryAfterSeconds: 15 }))
    const res = await GET(request('queue=my-queue'))
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('15')
    const body = await res.json()
    expect(body).toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
    expect(body).not.toHaveProperty('jobs')
  })

  it('returns 503 when the external queue has no job inspector', async () => {
    inspectRecentJobs.mockRejectedValueOnce(new QueueIntrospectionUnavailableError())
    const res = await GET(request('queue=my-queue'))
    expect(res.status).toBe(503)
    expect(reportError).not.toHaveBeenCalled()
  })

  it('returns 401 when unauthenticated', async () => {
    authState.auth = null
    const res = await GET(request('queue=my-queue'))
    expect(res.status).toBe(401)
  })

  it('returns 400 for a missing required ?queue=', async () => {
    const res = await GET(request(''))
    expect(res.status).toBe(400)
    expect(inspectRecentJobs).not.toHaveBeenCalled()
  })

  it('returns an empty, non-erroring result for an unregistered queue name — never forwards it to the strategy', async () => {
    const res = await GET(request('queue=not-registered'))

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({ jobs: [], crossTenant: false })
    expect(inspectRecentJobs).not.toHaveBeenCalled()
  })

  it('delegates to inspectRecentJobs with the authorized selected organization rather than home auth.orgId', async () => {
    authState.auth = { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-home', isSuperAdmin: true }
    resolveAuthorizedOrganizationIdForRequest.mockResolvedValueOnce('org-selected')

    const req = request('queue=my-queue&state=failed&limit=5&id=job-1')
    await GET(req)

    expect(resolveAuthorizedOrganizationIdForRequest).toHaveBeenCalledWith({
      container,
      auth: authState.auth,
      request: req,
      allowAllOrganizations: true,
    })
    expect(inspectRecentJobs).toHaveBeenCalledWith(expect.objectContaining({
      queue: 'my-queue',
      state: 'failed',
      limit: 5,
      id: 'job-1',
      actor: { actorUserId: 'user-1', tenantId: 'tenant-1', organizationId: 'org-selected', isSuperAdmin: true },
    }))
  })

  it('defaults isSuperAdmin to false when auth omits it', async () => {
    await GET(request('queue=my-queue'))

    expect(inspectRecentJobs).toHaveBeenCalledWith(expect.objectContaining({
      actor: { actorUserId: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1', isSuperAdmin: false },
    }))
  })

  it('propagates 403 and 422 organization scope errors without calling inspectRecentJobs', async () => {
    resolveAuthorizedOrganizationIdForRequest.mockRejectedValueOnce(new CrudHttpError(403, { error: 'Forbidden' }))
    const res403 = await GET(request('queue=my-queue'))
    expect(res403.status).toBe(403)
    expect(inspectRecentJobs).not.toHaveBeenCalled()

    resolveAuthorizedOrganizationIdForRequest.mockRejectedValueOnce(
      new CrudHttpError(422, { error: 'Invalid organization', code: 'organization_selection_invalid' }),
    )
    const res422 = await GET(request('queue=my-queue'))
    expect(res422.status).toBe(422)
    expect(inspectRecentJobs).not.toHaveBeenCalled()
  })

  it('fails closed with 500 instead of silently falling back to home auth.orgId when scope resolution throws', async () => {
    const scopeError = new Error('scope lookup failed')
    resolveAuthorizedOrganizationIdForRequest.mockRejectedValueOnce(scopeError)

    const res = await GET(request('queue=my-queue'))
    expect(res.status).toBe(500)
    expect(inspectRecentJobs).not.toHaveBeenCalled()
    expect(reportError).toHaveBeenCalledWith(scopeError, expect.objectContaining({
      module: 'configs',
      code: QUEUE_STATUS_ERROR_CODES.inspectFailed,
      attributes: { queue: 'my-queue' },
    }))
  })

  it('returns 500 and reports the failure with a stable configs code when the inspector throws', async () => {
    const failure = new Error('boom')
    inspectRecentJobs.mockRejectedValueOnce(failure)

    const res = await GET(request('queue=my-queue'))

    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'Failed to load job' })
    expect(reportError).toHaveBeenCalledWith(failure, expect.objectContaining({
      module: 'configs',
      code: QUEUE_STATUS_ERROR_CODES.inspectFailed,
      attributes: { queue: 'my-queue' },
    }))
  })

  it('returns 503 with the timeout reason code when the queue backend does not answer', async () => {
    const { withQueueReadTimeout } = jest.requireActual('../../../../lib/queue-status') as typeof import('../../../../lib/queue-status')
    inspectRecentJobs.mockImplementationOnce(async () => withQueueReadTimeout('my-queue', new Promise<never>(() => {}), 10))

    const res = await GET(request('queue=my-queue'))

    expect(res.status).toBe(503)
    expect(reportError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      code: QUEUE_STATUS_ERROR_CODES.queueReadTimeout,
    }))
  })

  it('never lets a failing telemetry bridge change the response', async () => {
    reportError.mockImplementationOnce(() => { throw new Error('bridge down') })
    inspectRecentJobs.mockRejectedValueOnce(new Error('boom'))

    const res = await GET(request('queue=my-queue'))

    expect(res.status).toBe(500)
  })
})

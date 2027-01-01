/** @jest-environment node */

const authState: { auth: { sub: string; tenantId: string | null; orgId: string | null; isSuperAdmin?: boolean } | null } = {
  auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
}

const userHasAllFeatures = jest.fn(async () => false)
const resolveAuthorizedOrganizationIdForRequest = jest.fn(async () => 'org-1' as string | null)
const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'rbacService') return { userHasAllFeatures }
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

const buildQueueStatusSnapshot = jest.fn(async () => ({ generatedAt: 'now', filter: { queue: null, type: null }, queues: [], canInspectPayloads: false }))
jest.mock('../../../lib/queue-status', () => ({
  buildQueueStatusSnapshot: (...args: unknown[]) => buildQueueStatusSnapshot(...args),
}))

const reportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError }),
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { GET } from '../route'
import { QUEUE_STATUS_ERROR_CODES } from '../../../lib/queue-status-telemetry'

beforeEach(() => {
  jest.clearAllMocks()
  authState.auth = { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' }
  resolveAuthorizedOrganizationIdForRequest.mockResolvedValue('org-1')
  userHasAllFeatures.mockResolvedValue(false)
  buildQueueStatusSnapshot.mockResolvedValue({ generatedAt: 'now', filter: { queue: null, type: null }, queues: [], canInspectPayloads: false })
})

describe('GET /api/configs/queues-status', () => {
  it('returns 401 when unauthenticated', async () => {
    authState.auth = null
    const res = await GET(new Request('http://localhost/api/configs/queues-status'))
    expect(res.status).toBe(401)
  })

  it('returns the snapshot and checks inspect_payloads against the authorized selected organization instead of home auth.orgId', async () => {
    resolveAuthorizedOrganizationIdForRequest.mockResolvedValueOnce('org-selected')
    userHasAllFeatures.mockResolvedValue(true)

    const req = new Request('http://localhost/api/configs/queues-status')
    const res = await GET(req)

    expect(res.status).toBe(200)
    expect(resolveAuthorizedOrganizationIdForRequest).toHaveBeenCalledWith({
      container,
      auth: authState.auth,
      request: req,
      allowAllOrganizations: true,
    })
    expect(buildQueueStatusSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ queue: null, type: null, canInspectPayloads: true }),
    )
    expect(userHasAllFeatures).toHaveBeenCalledWith(
      'user-1',
      ['configs.queues_status.inspect_payloads'],
      { tenantId: 'tenant-1', organizationId: 'org-selected' },
    )
  })

  it('propagates 403 and 422 scope rejections without falling back to home auth.orgId', async () => {
    resolveAuthorizedOrganizationIdForRequest.mockRejectedValueOnce(new CrudHttpError(403, { error: 'Forbidden' }))
    const res403 = await GET(new Request('http://localhost/api/configs/queues-status'))
    expect(res403.status).toBe(403)
    expect(userHasAllFeatures).not.toHaveBeenCalled()
    expect(buildQueueStatusSnapshot).not.toHaveBeenCalled()

    resolveAuthorizedOrganizationIdForRequest.mockRejectedValueOnce(
      new CrudHttpError(422, { error: 'Invalid organization', code: 'organization_selection_invalid' }),
    )
    const res422 = await GET(new Request('http://localhost/api/configs/queues-status'))
    expect(res422.status).toBe(422)
    expect(userHasAllFeatures).not.toHaveBeenCalled()
    expect(buildQueueStatusSnapshot).not.toHaveBeenCalled()
  })

  it('fails closed with 500 if organization scope resolution throws an unexpected error instead of falling back to home auth.orgId', async () => {
    const scopeError = new Error('directory scope unavailable')
    resolveAuthorizedOrganizationIdForRequest.mockRejectedValueOnce(scopeError)

    const res = await GET(new Request('http://localhost/api/configs/queues-status'))
    expect(res.status).toBe(500)
    expect(userHasAllFeatures).not.toHaveBeenCalled()
    expect(buildQueueStatusSnapshot).not.toHaveBeenCalled()
    expect(reportError).toHaveBeenCalledWith(scopeError, expect.objectContaining({
      module: 'configs',
      code: QUEUE_STATUS_ERROR_CODES.snapshotFailed,
    }))
  })

  it('parses ?queue= and ?type= and passes them through', async () => {
    const res = await GET(new Request('http://localhost/api/configs/queues-status?queue=my-queue&type=my-type'))

    expect(res.status).toBe(200)
    expect(buildQueueStatusSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ queue: 'my-queue', type: 'my-type' }),
    )
  })

  it('returns 500 when the snapshot builder throws', async () => {
    buildQueueStatusSnapshot.mockRejectedValueOnce(new Error('boom'))

    const res = await GET(new Request('http://localhost/api/configs/queues-status'))

    expect(res.status).toBe(500)
  })

  it('defaults canInspectPayloads to false when the rbac check throws', async () => {
    userHasAllFeatures.mockRejectedValueOnce(new Error('rbac unavailable'))

    const res = await GET(new Request('http://localhost/api/configs/queues-status'))

    expect(res.status).toBe(200)
    expect(buildQueueStatusSnapshot).toHaveBeenCalledWith(expect.objectContaining({ canInspectPayloads: false }))
  })

  it('returns 500 and reports the failure with a stable configs code when the snapshot fails', async () => {
    const failure = new Error('redis exploded')
    buildQueueStatusSnapshot.mockRejectedValueOnce(failure)

    const res = await GET(new Request('http://localhost/api/configs/queues-status'))

    expect(res.status).toBe(500)
    expect(JSON.stringify(await res.json())).not.toContain('redis exploded')
    expect(reportError).toHaveBeenCalledWith(failure, expect.objectContaining({
      module: 'configs',
      code: QUEUE_STATUS_ERROR_CODES.snapshotFailed,
    }))
  })
})

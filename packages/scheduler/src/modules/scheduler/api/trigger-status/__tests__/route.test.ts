import { NextRequest } from 'next/server'
import { INSTALLATION_SUPER_ADMIN_CHECKER_DI_KEY } from '@open-mercato/shared/lib/auth/installationSuperAdmin'

const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockReadSchedulerTriggerStatus = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('../../../../../trigger-provider/runtime.js', () => ({
  readSchedulerTriggerStatus: (...args: unknown[]) => mockReadSchedulerTriggerStatus(...args),
}))

import { GET, metadata } from '../route'

function makeRequest(url = 'http://localhost/api/scheduler/trigger-status'): NextRequest {
  return new NextRequest(url)
}

function makeContainer(checker?: (auth: unknown) => Promise<boolean>) {
  return {
    hasRegistration: (key: string) => Boolean(checker && key === INSTALLATION_SUPER_ADMIN_CHECKER_DI_KEY),
    resolve: (key: string) => {
      if (checker && key === INSTALLATION_SUPER_ADMIN_CHECKER_DI_KEY) return checker
      throw new Error(`Missing registration ${key}`)
    },
  }
}

describe('GET /api/scheduler/trigger-status', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('declares auth and scheduler.jobs.view route metadata', () => {
    expect(metadata).toEqual({
      GET: {
        requireAuth: true,
        requireFeatures: ['scheduler.jobs.view'],
      },
    })
  })

  it('returns 401 for unauthenticated requests', async () => {
    mockGetAuthFromRequest.mockResolvedValue(null)
    const response = await GET(makeRequest())
    expect(response.status).toBe(401)
    expect(mockCreateRequestContainer).not.toHaveBeenCalled()
    expect(mockReadSchedulerTriggerStatus).not.toHaveBeenCalled()
  })

  it('returns 403 and fails closed when the live superadmin checker is missing or rejects', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', isSuperAdmin: true, isApiKey: true })
    mockCreateRequestContainer.mockResolvedValue(makeContainer(undefined))

    const missingCheckerRes = await GET(makeRequest())
    expect(missingCheckerRes.status).toBe(403)
    expect(mockReadSchedulerTriggerStatus).not.toHaveBeenCalled()

    const denyChecker = jest.fn(async () => false)
    mockCreateRequestContainer.mockResolvedValue(makeContainer(denyChecker))
    const deniedRes = await GET(makeRequest())
    expect(deniedRes.status).toBe(403)
    expect(denyChecker).toHaveBeenCalledTimes(1)
    expect(mockReadSchedulerTriggerStatus).not.toHaveBeenCalled()
  })

  it('returns a sanitized payload for a live interactive superadmin and strips extra fields', async () => {
    const auth = { sub: '00000000-0000-4000-8000-000000000001', isSuperAdmin: true, tenantId: 'tenant-1' }
    mockGetAuthFromRequest.mockResolvedValue(auth)
    mockCreateRequestContainer.mockResolvedValue(makeContainer(async () => true))
    mockReadSchedulerTriggerStatus.mockResolvedValue({
      status: {
        provider: 'open-mercato/postgres',
        mode: 'explicit',
        state: 'degraded',
        observedAt: '2026-12-11T12:00:00.000Z',
        reasonCode: 'attention_required',
        // Extra fields that must never leak out of the route
        brokerUrl: 'redis://secret@host:6379',
        tenantId: 'tenant-1',
        processInstanceId: 'pod-xyz',
      },
      attentionRequiredCount: 2,
    })

    const response = await GET(makeRequest('http://localhost/api/scheduler/trigger-status?fresh=1'))
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(mockReadSchedulerTriggerStatus).toHaveBeenCalledWith({ fresh: true })

    const body = await response.json()
    expect(body).toEqual({
      provider: 'open-mercato/postgres',
      mode: 'explicit',
      state: 'degraded',
      observedAt: '2026-12-11T12:00:00.000Z',
      reasonCode: 'attention_required',
    })
    expect(Object.keys(body).sort()).toEqual(['mode', 'observedAt', 'provider', 'reasonCode', 'state'])
  })

  it('passes fresh=false by default and allows null observedAt for unknown status', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', isSuperAdmin: true })
    mockCreateRequestContainer.mockResolvedValue(makeContainer(async () => true))
    mockReadSchedulerTriggerStatus.mockResolvedValue({
      status: {
        provider: 'open-mercato/bullmq',
        mode: 'default',
        state: 'unknown',
        observedAt: null,
        reasonCode: 'provider_not_initialized',
      },
    })

    const response = await GET(makeRequest())
    expect(response.status).toBe(200)
    expect(mockReadSchedulerTriggerStatus).toHaveBeenCalledWith({ fresh: false })
    expect(await response.json()).toEqual({
      provider: 'open-mercato/bullmq',
      mode: 'default',
      state: 'unknown',
      observedAt: null,
      reasonCode: 'provider_not_initialized',
    })
  })
})

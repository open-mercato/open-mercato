/** @jest-environment node */

import type { AuthContext } from '@open-mercato/shared/lib/auth/server'

const SUPERADMIN_USER_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_USER_ID = '33333333-3333-4333-8333-333333333333'
const ORG_ID = '44444444-4444-4444-8444-444444444444'

const authState: { auth: AuthContext } = { auth: null }

const mockFindOne = jest.fn()
const mockFind = jest.fn()
const mockEm = {
  fork: jest.fn(),
  findOne: mockFindOne,
  find: mockFind,
}
mockEm.fork.mockReturnValue(mockEm)

const mockContainer = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return mockEm
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

const mockIsStaffTenantActive = jest.fn(async () => true)
const mockGetModuleResourceUsageReport = jest.fn(() => ({
  startedAt: '2026-12-09T00:00:00.000Z',
  generatedAt: '2026-12-09T01:00:00.000Z',
  intervalMs: 300_000,
  modules: [],
  buckets: [],
}))
const mockClearModuleResourceUsageData = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => authState.auth),
}))

jest.mock('@open-mercato/core/modules/auth/lib/tenantEligibility', () => ({
  isStaffTenantActive: (...args: unknown[]) => mockIsStaffTenantActive(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/tenantDataEncryptionService', () => ({
  runWithSealedReadsKept: <T,>(fn: () => Promise<T>) => fn(),
}))

jest.mock('@open-mercato/shared/lib/modules/resource-usage', () => ({
  getModuleResourceUsageReport: () => mockGetModuleResourceUsageReport(),
  clearModuleResourceUsageData: () => mockClearModuleResourceUsageData(),
}))

import { User, UserAcl } from '@open-mercato/core/modules/auth/data/entities'
import { DELETE, GET, openApi } from '../route'

function setupLiveSuperAdminDb(options?: {
  isSuperAdmin?: boolean
  organizationsJson?: string[] | null
}) {
  const isSuperAdmin = options?.isSuperAdmin ?? true
  const organizationsJson = options?.organizationsJson === undefined ? null : options.organizationsJson

  mockFindOne.mockImplementation(async (entity: unknown) => {
    if (entity === User) {
      return {
        id: SUPERADMIN_USER_ID,
        tenantId: TENANT_ID,
        isConfirmed: true,
        kind: 'human',
        isSuspended: false,
      }
    }
    if (entity === UserAcl) {
      return {
        isSuperAdmin,
        organizationsJson,
      }
    }
    return null
  })
  mockFind.mockResolvedValue([])
}

const originalNodeEnv = process.env.NODE_ENV

beforeEach(() => {
  jest.clearAllMocks()
  mockEm.fork.mockReturnValue(mockEm)
  mockIsStaffTenantActive.mockResolvedValue(true)
  authState.auth = null
  setupLiveSuperAdminDb()
  ;(process.env as Record<string, string | undefined>).NODE_ENV = originalNodeEnv
})

afterAll(() => {
  ;(process.env as Record<string, string | undefined>).NODE_ENV = originalNodeEnv
})

describe('/api/configs/module-telemetry', () => {
  describe('GET', () => {
    it('returns 401 with private no-store header when unauthenticated', async () => {
      authState.auth = null

      const res = await GET(new Request('http://localhost/api/configs/module-telemetry'))

      expect(res.status).toBe(401)
      expect(res.headers.get('cache-control')).toBe('private, no-store')
      expect(mockGetModuleResourceUsageReport).not.toHaveBeenCalled()
    })

    it('returns 403 for a non-superadmin tenant user even with configs.system_status.view', async () => {
      authState.auth = {
        sub: SUPERADMIN_USER_ID,
        tenantId: TENANT_ID,
        orgId: ORG_ID,
        roles: ['admin'],
        isSuperAdmin: false,
      }
      setupLiveSuperAdminDb({ isSuperAdmin: false })

      const res = await GET(new Request('http://localhost/api/configs/module-telemetry'))

      expect(res.status).toBe(403)
      expect(res.headers.get('cache-control')).toBe('private, no-store')
      expect(await res.json()).toEqual({ error: 'Forbidden' })
      expect(mockGetModuleResourceUsageReport).not.toHaveBeenCalled()
    })

    it('returns 403 for an org-restricted superadmin grant', async () => {
      authState.auth = {
        sub: SUPERADMIN_USER_ID,
        tenantId: TENANT_ID,
        orgId: ORG_ID,
        roles: ['superadmin'],
        isSuperAdmin: true,
      }
      setupLiveSuperAdminDb({ isSuperAdmin: true, organizationsJson: [ORG_ID] })

      const res = await GET(new Request('http://localhost/api/configs/module-telemetry'))

      expect(res.status).toBe(403)
      expect(res.headers.get('cache-control')).toBe('private, no-store')
      expect(mockGetModuleResourceUsageReport).not.toHaveBeenCalled()
    })

    it('returns 403 for an impersonated or delegated session', async () => {
      authState.auth = {
        sub: SUPERADMIN_USER_ID,
        tenantId: TENANT_ID,
        orgId: null,
        actorUserId: OTHER_USER_ID,
        roles: ['superadmin'],
        isSuperAdmin: true,
      }

      const res = await GET(new Request('http://localhost/api/configs/module-telemetry'))

      expect(res.status).toBe(403)
      expect(res.headers.get('cache-control')).toBe('private, no-store')
      expect(mockGetModuleResourceUsageReport).not.toHaveBeenCalled()
    })

    it('returns 403 for an API key principal', async () => {
      authState.auth = {
        sub: `api_key:${SUPERADMIN_USER_ID}`,
        tenantId: TENANT_ID,
        orgId: null,
        isApiKey: true,
        keyId: SUPERADMIN_USER_ID,
        isSuperAdmin: true,
      }

      const res = await GET(new Request('http://localhost/api/configs/module-telemetry'))

      expect(res.status).toBe(403)
      expect(res.headers.get('cache-control')).toBe('private, no-store')
      expect(mockGetModuleResourceUsageReport).not.toHaveBeenCalled()
    })

    it('returns 200 with Cache-Control: private, no-store for a live installation superadmin', async () => {
      authState.auth = {
        sub: SUPERADMIN_USER_ID,
        tenantId: TENANT_ID,
        orgId: null,
        roles: ['superadmin'],
        isSuperAdmin: true,
      }

      const res = await GET(new Request('http://localhost/api/configs/module-telemetry'))

      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toBe('private, no-store')
      expect(mockGetModuleResourceUsageReport).toHaveBeenCalledTimes(1)
      const body = await res.json()
      expect(body).toMatchObject({
        startedAt: '2026-12-09T00:00:00.000Z',
        canClearTelemetry: false,
      })
    })
  })

  describe('DELETE', () => {
    it('returns 401 when unauthenticated', async () => {
      authState.auth = null

      const res = await DELETE(new Request('http://localhost/api/configs/module-telemetry', { method: 'DELETE' }))

      expect(res.status).toBe(401)
      expect(res.headers.get('cache-control')).toBe('private, no-store')
      expect(mockClearModuleResourceUsageData).not.toHaveBeenCalled()
    })

    it('returns 403 Forbidden for a non-superadmin even in development mode', async () => {
      ;(process.env as Record<string, string | undefined>).NODE_ENV = 'development'
      authState.auth = {
        sub: SUPERADMIN_USER_ID,
        tenantId: TENANT_ID,
        orgId: ORG_ID,
        roles: ['admin'],
        isSuperAdmin: false,
      }
      setupLiveSuperAdminDb({ isSuperAdmin: false })

      const res = await DELETE(new Request('http://localhost/api/configs/module-telemetry', { method: 'DELETE' }))

      expect(res.status).toBe(403)
      expect(res.headers.get('cache-control')).toBe('private, no-store')
      expect(await res.json()).toEqual({ error: 'Forbidden' })
      expect(mockClearModuleResourceUsageData).not.toHaveBeenCalled()
    })

    it('returns 403 for a live installation superadmin outside development mode', async () => {
      ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'
      authState.auth = {
        sub: SUPERADMIN_USER_ID,
        tenantId: TENANT_ID,
        orgId: null,
        roles: ['superadmin'],
        isSuperAdmin: true,
      }

      const res = await DELETE(new Request('http://localhost/api/configs/module-telemetry', { method: 'DELETE' }))

      expect(res.status).toBe(403)
      expect(res.headers.get('cache-control')).toBe('private, no-store')
      expect(mockClearModuleResourceUsageData).not.toHaveBeenCalled()
    })

    it('clears telemetry and returns 200 with private no-store header for a live superadmin in development mode', async () => {
      ;(process.env as Record<string, string | undefined>).NODE_ENV = 'development'
      authState.auth = {
        sub: SUPERADMIN_USER_ID,
        tenantId: TENANT_ID,
        orgId: null,
        roles: ['superadmin'],
        isSuperAdmin: true,
      }

      const res = await DELETE(new Request('http://localhost/api/configs/module-telemetry', { method: 'DELETE' }))

      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toBe('private, no-store')
      expect(await res.json()).toEqual({ cleared: true })
      expect(mockClearModuleResourceUsageData).toHaveBeenCalledTimes(1)
    })
  })

  it('documents 403 error responses on GET and DELETE in openApi', () => {
    expect(openApi.methods?.GET?.errors?.some((err) => err.status === 403)).toBe(true)
    expect(openApi.methods?.DELETE?.errors?.some((err) => err.status === 403)).toBe(true)
  })
})

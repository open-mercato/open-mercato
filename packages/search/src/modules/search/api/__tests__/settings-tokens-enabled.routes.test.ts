/** @jest-environment node */
import { TokenSearchStrategy } from '../../../../strategies/token.strategy'

const mockAuth = jest.fn()
const mockContainer = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: () => mockAuth(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: () => mockContainer(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('../../lib/reindex-scope', () => ({
  resolveReindexOrganizationScope: jest.fn(async () => ({ ok: true, organizationIds: [] })),
  canReadReindexProgress: jest.fn(() => false),
}))

jest.mock('../../lib/reindex-lock', () => ({
  getReindexLockStatus: jest.fn(async () => null),
}))

import { GET } from '../settings/route'

describe('GET /api/search/settings OM_SEARCH_ENABLED handling', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    process.env = { ...originalEnv }
    mockAuth.mockResolvedValue({ sub: 'user-1', tenantId: null, orgId: null })
    const tokenStrategy = new TokenSearchStrategy({} as any)
    mockContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'searchService') return { getDefaultStrategies: () => ['tokens'] }
        if (name === 'searchStrategies') return [tokenStrategy]
        if (name === 'vectorStoreResolver') return null
        return null
      },
      dispose: jest.fn(),
    })
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    jest.restoreAllMocks()
  })

  it.each(['false', '0', 'no', 'off', 'FALSE'])(
    'reports tokensEnabled=false and tokens strategy available=false for OM_SEARCH_ENABLED=%s',
    async (rawValue) => {
      process.env.OM_SEARCH_ENABLED = rawValue
      const res = await GET(new Request('http://localhost/api/search/settings'))
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.settings.tokensEnabled).toBe(false)
      expect(body.settings.strategies).toEqual([
        expect.objectContaining({ id: 'tokens', available: false }),
      ])
    },
  )

  it.each([undefined, 'true', '1', 'yes', 'on'])(
    'reports tokensEnabled=true and tokens strategy available=true for OM_SEARCH_ENABLED=%s',
    async (rawValue) => {
      if (rawValue === undefined) delete process.env.OM_SEARCH_ENABLED
      else process.env.OM_SEARCH_ENABLED = rawValue
      const res = await GET(new Request('http://localhost/api/search/settings'))
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.settings.tokensEnabled).toBe(true)
      expect(body.settings.strategies).toEqual([
        expect.objectContaining({ id: 'tokens', available: true }),
      ])
    },
  )
})

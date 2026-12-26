const mockGetAuthFromRequest = jest.fn()
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

const mockCreateRequestContainer = jest.fn()
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => ({ get: () => null }),
}))

import type { ConfigScope, ModuleConfigRecord } from '@open-mercato/core/modules/configs/lib/module-config-service'
import {
  OPTIMISTIC_LOCK_HEADER_NAME,
  OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { GET, POST } from '../settings/global-search/route'

const TENANT_ID = '11111111-1111-1111-1111-111111111111'
const ROUTE_URL = 'http://localhost/api/search/settings/global-search'

type StoredRow = { value: unknown; updatedAt: string }

function createConfigStore() {
  const rows = new Map<string, StoredRow>()
  let tick = Date.parse('2026-12-01T10:00:00.000Z')
  const keyFor = (tenantId: string | null) => tenantId ?? '__instance__'
  const toRecord = (name: string, tenantId: string | null, row: StoredRow): ModuleConfigRecord => ({
    id: `${keyFor(tenantId)}:${name}`,
    moduleId: 'search',
    name,
    value: row.value,
    source: tenantId ? 'tenant' : 'instance',
    createdAt: row.updatedAt,
    updatedAt: row.updatedAt,
  } as ModuleConfigRecord)

  const service = {
    async getRecord(_moduleId: string, name: string, scope?: ConfigScope) {
      const tenantId = scope?.tenantId ?? null
      if (tenantId) {
        const scoped = rows.get(keyFor(tenantId))
        if (scoped) return toRecord(name, tenantId, scoped)
      }
      const instance = rows.get(keyFor(null))
      return instance ? toRecord(name, null, instance) : null
    },
    async setValue(_moduleId: string, name: string, value: unknown, scope?: ConfigScope) {
      const tenantId = scope?.tenantId ?? null
      tick += 1000
      const row = { value, updatedAt: new Date(tick).toISOString() }
      rows.set(keyFor(tenantId), row)
      return toRecord(name, tenantId, row)
    },
  }

  const seed = (tenantId: string | null, value: unknown) => service.setValue('search', 'global_search_strategies', value, { tenantId })
  return { service, rows, seed, keyFor }
}

function useContainerFor(store: ReturnType<typeof createConfigStore>) {
  mockCreateRequestContainer.mockImplementation(async () => ({
    resolve: (name: string) => {
      if (name === 'moduleConfigService') return store.service
      if (name === 'rbacService') {
        return { resolveFeatureOrganizationAccess: async () => ({ unrestricted: true, filterOrganizationIds: () => [] }) }
      }
      throw new Error(`[internal] unknown token ${name}`)
    },
    hasRegistration: () => false,
    dispose: jest.fn().mockResolvedValue(undefined),
  }))
}

function postRequest(enabledStrategies: string[], expectedUpdatedAt?: string | null) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (expectedUpdatedAt) headers[OPTIMISTIC_LOCK_HEADER_NAME] = expectedUpdatedAt
  return new Request(ROUTE_URL, { method: 'POST', headers, body: JSON.stringify({ enabledStrategies }) })
}

async function readSettings() {
  const response = await GET(new Request(ROUTE_URL))
  expect(response.status).toBe(200)
  return (await response.json()) as { enabledStrategies: string[]; source: string; updatedAt: string | null }
}

describe('POST /api/search/settings/global-search optimistic locking (#11622)', () => {
  const previousLockEnv = process.env.OM_OPTIMISTIC_LOCK

  beforeEach(() => {
    delete process.env.OM_OPTIMISTIC_LOCK
    mockGetAuthFromRequest.mockReset()
    mockCreateRequestContainer.mockReset()
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: TENANT_ID, orgId: null })
  })

  afterAll(() => {
    if (previousLockEnv === undefined) delete process.env.OM_OPTIMISTIC_LOCK
    else process.env.OM_OPTIMISTIC_LOCK = previousLockEnv
  })

  it('returns the stored version from GET', async () => {
    const store = createConfigStore()
    const saved = await store.seed(TENANT_ID, ['fulltext', 'tokens'])
    useContainerFor(store)

    const settings = await readSettings()

    expect(settings.enabledStrategies).toEqual(['fulltext', 'tokens'])
    expect(settings.source).toBe('tenant')
    expect(settings.updatedAt).toBe(saved.updatedAt)
  })

  it('rejects a save based on a stale version with 409 and keeps the stored value', async () => {
    const store = createConfigStore()
    await store.seed(TENANT_ID, ['fulltext', 'tokens'])
    useContainerFor(store)
    const pageA = await readSettings()
    const pageB = await readSettings()

    const first = await POST(postRequest(['tokens'], pageB.updatedAt))
    expect(first.status).toBe(200)

    const stale = await POST(postRequest(['fulltext', 'tokens', 'vector'], pageA.updatedAt))
    expect(stale.status).toBe(409)
    const body = await stale.json()
    expect(body.code).toBe('optimistic_lock_conflict')
    expect(body.expectedUpdatedAt).toBe(pageA.updatedAt)
    expect(store.rows.get(store.keyFor(TENANT_ID))?.value).toEqual(['tokens'])
  })

  it('returns the new version from a successful save so the next save from the same page passes', async () => {
    const store = createConfigStore()
    await store.seed(TENANT_ID, ['fulltext', 'tokens'])
    useContainerFor(store)
    const page = await readSettings()

    const first = await POST(postRequest(['fulltext'], page.updatedAt))
    expect(first.status).toBe(200)
    const firstBody = await first.json()
    expect(firstBody.updatedAt).toBeTruthy()
    expect(firstBody.updatedAt).not.toBe(page.updatedAt)

    const second = await POST(postRequest(['fulltext', 'vector'], firstBody.updatedAt))
    expect(second.status).toBe(200)
    expect(store.rows.get(store.keyFor(TENANT_ID))?.value).toEqual(['fulltext', 'vector'])
  })

  it('accepts the first save of a never-saved tenant sent with the not-yet-saved version', async () => {
    const store = createConfigStore()
    useContainerFor(store)
    const page = await readSettings()
    expect(page.source).toBe('env')
    expect(page.updatedAt).toBeNull()

    const response = await POST(postRequest(['tokens'], OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION))

    expect(response.status).toBe(200)
    expect(store.rows.get(store.keyFor(TENANT_ID))?.value).toEqual(['tokens'])
  })

  it('rejects a stale first save once another admin created the tenant row', async () => {
    const store = createConfigStore()
    useContainerFor(store)

    const adminB = await POST(postRequest(['fulltext', 'tokens'], OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION))
    expect(adminB.status).toBe(200)

    const adminA = await POST(postRequest(['fulltext', 'vector'], OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION))
    expect(adminA.status).toBe(409)
    const body = await adminA.json()
    expect(body.code).toBe('optimistic_lock_conflict')
    expect(body.expectedUpdatedAt).toBe(OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION)
    expect(store.rows.get(store.keyFor(TENANT_ID))?.value).toEqual(['fulltext', 'tokens'])
  })

  it('keeps last-write-wins for callers that send no version header', async () => {
    const store = createConfigStore()
    await store.seed(TENANT_ID, ['fulltext', 'tokens'])
    useContainerFor(store)

    const response = await POST(postRequest(['vector']))

    expect(response.status).toBe(200)
    expect(store.rows.get(store.keyFor(TENANT_ID))?.value).toEqual(['vector'])
  })

  it('accepts the first tenant save over an inherited instance row with the version GET returned', async () => {
    const store = createConfigStore()
    await store.seed(null, ['fulltext', 'vector', 'tokens'])
    useContainerFor(store)
    const page = await readSettings()
    expect(page.source).toBe('instance')

    const response = await POST(postRequest(['tokens'], page.updatedAt))

    expect(response.status).toBe(200)
    expect(store.rows.get(store.keyFor(TENANT_ID))?.value).toEqual(['tokens'])
    expect(store.rows.get(store.keyFor(null))?.value).toEqual(['fulltext', 'vector', 'tokens'])
  })

  it('does not enforce the lock when OM_OPTIMISTIC_LOCK is off', async () => {
    const store = createConfigStore()
    await store.seed(TENANT_ID, ['fulltext', 'tokens'])
    useContainerFor(store)
    const page = await readSettings()
    await POST(postRequest(['tokens'], page.updatedAt))
    process.env.OM_OPTIMISTIC_LOCK = 'off'

    const response = await POST(postRequest(['vector'], page.updatedAt))

    expect(response.status).toBe(200)
    expect(store.rows.get(store.keyFor(TENANT_ID))?.value).toEqual(['vector'])
  })
})

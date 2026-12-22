// Integration test for issue #10179 on release/v0.9.x:
// Exercises makeCrudRoute with ENABLE_CRUD_API_CACHE=true against real
// persistent cache strategies (sqlite and jsonfile) wired with the tenant
// record sealer.

jest.mock('@open-mercato/cache', () => jest.requireActual('../../../../../cache/src/index'), { virtual: true })

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { createCacheService, runWithCacheTenant, type CacheStrategy } from '@open-mercato/cache'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { registerApiInterceptors } from '@open-mercato/shared/lib/crud/interceptor-registry'
import { createTenantCacheRecordSealer } from '../../cache/tenant-record-sealer'
import { generateDek } from '../../encryption/aes'

const tenantA = '11111111-1111-4111-8111-111111111111'
const tenantB = '22222222-2222-4222-8222-222222222222'
const orgA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const orgB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

type Actor = { sub: string; tenantId: string; orgId: string; roles: string[] }

let activeActor: Actor = { sub: 'user-a', tenantId: tenantA, orgId: orgA, roles: ['admin'] }
let activeCache: CacheStrategy

const peopleByTenant: Record<string, Array<{ id: string; displayName: string; primaryEmail: string }>> = {
  [tenantA]: [{ id: 'person-a', displayName: 'Alice Secret', primaryEmail: 'alice.secret@tenant-a.invalid' }],
  [tenantB]: [{ id: 'person-b', displayName: 'Bob Private', primaryEmail: 'bob.private@tenant-b.invalid' }],
}

const queryEngine = {
  query: jest.fn(async () => {
    const items = peopleByTenant[activeActor.tenantId] ?? []
    return {
      items: items.map((item) => ({
        ...item,
        tenant_id: activeActor.tenantId,
        organization_id: activeActor.orgId,
      })),
      total: items.length,
    }
  }),
}

const container = {
  resolve: (name: string) => ({
    em: {},
    queryEngine,
    cache: activeCache,
    accessLogService: { log: jest.fn(async () => {}) },
  } as Record<string, unknown>)[name],
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => container,
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromCookies: async () => activeActor,
  getAuthFromRequest: async () => activeActor,
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: activeActor.orgId,
    filterIds: [activeActor.orgId],
    allowedIds: [activeActor.orgId],
    tenantId: activeActor.tenantId,
  })),
}))

jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => ({
  setRecordCustomFields: jest.fn(async () => {}),
}))

class PersonFixture {}

const route = makeCrudRoute({
  metadata: { GET: { requireAuth: true } },
  orm: { entity: PersonFixture, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
  events: { module: 'customers', entity: 'person' },
  indexer: { entityType: 'customers:person' },
  list: {
    schema: z.object({
      page: z.coerce.number().default(1),
      pageSize: z.coerce.number().default(50),
      search: z.string().optional(),
    }),
    entityId: 'customers:person',
    fields: ['id', 'displayName', 'primaryEmail'],
    transformItem: (item: { id: string; displayName: string; primaryEmail: string }) => ({
      id: item.id,
      displayName: item.displayName,
      primaryEmail: item.primaryEmail,
    }),
  },
})

function requestAs(actor: Actor, path = '/api/customers/people?page=1&pageSize=10&search=alice.secret@tenant-a.invalid') {
  activeActor = actor
  return runWithCacheTenant(actor.tenantId, () => route.GET(new Request(`http://x${path}`)))
}

describe.each(['jsonfile', 'sqlite'] as const)('CRUD factory persistent cache sealing (%s)', (strategy) => {
  const prevCacheFlag = process.env.ENABLE_CRUD_API_CACHE
  const prevMode = process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE
  const prevEncryption = process.env.TENANT_DATA_ENCRYPTION
  let directory: string

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), `om-crud-cache-seal-${strategy}-`))
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'write'
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    jest.clearAllMocks()
    registerApiInterceptors([])
  })

  afterEach(async () => {
    await activeCache?.close?.()
    if (prevCacheFlag === undefined) delete process.env.ENABLE_CRUD_API_CACHE
    else process.env.ENABLE_CRUD_API_CACHE = prevCacheFlag
    if (prevMode === undefined) delete process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE
    else process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = prevMode
    if (prevEncryption === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = prevEncryption
    await rm(directory, { recursive: true, force: true })
  })

  function storeOptions() {
    return strategy === 'jsonfile'
      ? { strategy: 'jsonfile' as const, jsonFilePath: join(directory, 'cache.json') }
      : { strategy: 'sqlite' as const, sqlitePath: join(directory, 'cache.db') }
  }

  async function readRawStoreContents(): Promise<string> {
    if (strategy === 'jsonfile') {
      return readFile(join(directory, 'cache.json'), 'utf8')
    }
    const { createRequire } = await import('node:module')
    const req = createRequire(join(process.cwd(), 'package.json'))
    const Database = req('better-sqlite3') as new (path: string) => {
      prepare(sql: string): { all(): unknown[] }
      close(): void
    }
    const db = new Database(join(directory, 'cache.db'))
    try {
      const entries = db.prepare('SELECT key, value FROM cache_entries').all()
      const tags = db.prepare('SELECT key, tag FROM cache_tags').all()
      return JSON.stringify({ entries, tags })
    } finally {
      db.close()
    }
  }

  it('prevents plaintext PII and search terms in persistent store, serves identical hits, isolates tenants, and falls back when key is missing', async () => {
    const keys = new Map<string, { tenantId: string; key: string; fetchedAt: number }>([
      [tenantA, { tenantId: tenantA, key: generateDek(), fetchedAt: 0 }],
      [tenantB, { tenantId: tenantB, key: generateDek(), fetchedAt: 0 }],
    ])
    const sealer = createTenantCacheRecordSealer(async () => ({
      getDek: async (tenantId) => (tenantId ? keys.get(tenantId) ?? null : null),
    }))
    const options = storeOptions()
    activeCache = createCacheService({ ...options, recordSealer: sealer })

    const actorA: Actor = { sub: 'user-a', tenantId: tenantA, orgId: orgA, roles: ['admin'] }
    const actorB: Actor = { sub: 'user-b', tenantId: tenantB, orgId: orgB, roles: ['admin'] }

    const firstA = await requestAs(actorA)
    expect(firstA.headers.get('x-om-cache')).toBe('miss')
    const firstABody = await firstA.json()
    expect(firstABody.items).toEqual(peopleByTenant[tenantA])

    const secondA = await requestAs(actorA)
    expect(secondA.headers.get('x-om-cache')).toBe('hit')
    expect((await secondA.json()).items).toEqual(firstABody.items)
    expect(queryEngine.query).toHaveBeenCalledTimes(1)

    const rawStore = await readRawStoreContents()
    expect(rawStore).toContain('sealed:v1:')
    expect(rawStore).toContain('v2:')
    expect(rawStore).not.toContain('Alice Secret')
    expect(rawStore).not.toContain('alice.secret@tenant-a.invalid')
    expect(rawStore).not.toContain('customers.person')
    expect(rawStore).not.toContain('crud|')

    // Tenant B gets its own isolated sealed entry under its own DEK.
    const firstB = await requestAs(actorB, '/api/customers/people?page=1&pageSize=10')
    expect(firstB.headers.get('x-om-cache')).toBe('miss')
    expect((await firstB.json()).items).toEqual(peopleByTenant[tenantB])
    expect(queryEngine.query).toHaveBeenCalledTimes(2)

    const rawStoreAfterB = await readRawStoreContents()
    expect(rawStoreAfterB).not.toContain('Bob Private')
    expect(rawStoreAfterB).not.toContain('bob.private@tenant-b.invalid')
    expect(rawStoreAfterB).not.toContain('customers.person')
    expect(rawStoreAfterB).not.toContain('crud|')

    // Invalidating tenant B leaves tenant A's sealed cache hit intact.
    await invalidateCrudCache(
      container as never,
      'customers.person',
      { id: 'person-b', organizationId: orgB, tenantId: tenantB },
      tenantB,
      'updated',
    )
    const hitAAfterInvalidateB = await requestAs(actorA)
    expect(hitAAfterInvalidateB.headers.get('x-om-cache')).toBe('hit')
    expect(queryEngine.query).toHaveBeenCalledTimes(2)

    const afterInvalidateB = await requestAs(actorB, '/api/customers/people?page=1&pageSize=10')
    expect(afterInvalidateB.headers.get('x-om-cache')).toBe('miss')
    expect(queryEngine.query).toHaveBeenCalledTimes(3)

    // Removing tenant A's DEK causes a cache miss / DB fallback with no plaintext persisted.
    keys.delete(tenantA)
    const fallbackA = await requestAs(actorA)
    expect(fallbackA.headers.get('x-om-cache')).toBe('miss')
    expect((await fallbackA.json()).items).toEqual(peopleByTenant[tenantA])
    expect(queryEngine.query).toHaveBeenCalledTimes(4)

    const rawStoreAfterFallback = await readRawStoreContents()
    expect(rawStoreAfterFallback).not.toContain('Alice Secret')
    expect(rawStoreAfterFallback).not.toContain('alice.secret@tenant-a.invalid')

    const hitB = await requestAs(actorB, '/api/customers/people?page=1&pageSize=10')
    expect(hitB.headers.get('x-om-cache')).toBe('hit')
    expect((await hitB.json()).items).toEqual(peopleByTenant[tenantB])
    expect(queryEngine.query).toHaveBeenCalledTimes(4)
  })
})

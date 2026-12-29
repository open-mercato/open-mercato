// Regression coverage for issue #14069:
// When a makeCrudRoute omits `list.entityId`, it executes the plain ORM fallback
// (`repo.find(where)`). Returning raw MikroORM entities with `@OneToMany`
// `Collection` properties (like `SalesDocumentTag.assignments`) caused
// `maybeStoreCrudCache` -> `safeClone` (`structuredClone`) to strip `toJSON()`
// and turn the `Collection` into a plain cyclic `{ owner: <circular> }` object,
// making `sealCacheRecord` (`JSON.stringify`) fail on 100% of requests.

jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: async (_tenantId: string | null, fn: () => Promise<unknown>) => fn(),
}), { virtual: true })

import { Collection, EntitySchema, MikroORM } from '@mikro-orm/core'
import { defineConfig } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { openCacheRecord, sealCacheRecord } from '../../../../../cache/src/record-sealing'
import type { CacheRecordSealer, CacheSealingIssue, CacheValue } from '@open-mercato/cache'

const organizationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const tenantId = '123e4567-e89b-12d3-a456-426614174000'

let ormRows: unknown[] = []
const findMock = jest.fn(async () => ormRows)
const sealingIssues: Array<Omit<CacheSealingIssue, 'strategy'>> = []

const sealedStore = new Map<string, { ciphertext: string }>()
const sealer: CacheRecordSealer = {
  seal: async (_tenantId, plaintext) => Buffer.from(plaintext, 'utf8').toString('base64'),
  open: async (_tenantId, ciphertext) => Buffer.from(ciphertext, 'base64').toString('utf8'),
}

const physicalKeyFor = (key: string) => `tenant:${tenantId}:key:sealed:v1:${key}`

const cache = {
  get: jest.fn(async (key: string) => {
    const sealed = sealedStore.get(key)
    if (!sealed) return null
    const opened = await openCacheRecord(sealer, physicalKeyFor(key), sealed, (issue) => {
      sealingIssues.push(issue)
    })
    return opened?.value ?? null
  }),
  set: jest.fn(async (key: string, value: CacheValue) => {
    const sealed = await sealCacheRecord(sealer, physicalKeyFor(key), value, (issue) => {
      sealingIssues.push(issue)
    })
    if (sealed) {
      sealedStore.set(key, sealed)
    }
  }),
  delete: jest.fn(async (key: string) => {
    sealedStore.delete(key)
  }),
  deleteByTags: jest.fn(async () => 0),
}

const container = {
  resolve: (name: string) => ({
    em: {
      getRepository: () => ({ find: findMock }),
    },
    cache,
    accessLogService: { log: jest.fn(async () => {}) },
  } as Record<string, unknown>)[name],
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => container,
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => {
  const buildAuth = () => ({
    sub: 'user-a',
    orgId: organizationId,
    tenantId,
    roles: ['admin'],
  })
  return {
    getAuthFromCookies: async () => buildAuth(),
    getAuthFromRequest: async () => buildAuth(),
  }
})

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: organizationId,
    filterIds: [organizationId],
    allowedIds: [organizationId],
    tenantId,
  })),
}))

jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => ({
  setRecordCustomFields: jest.fn(async () => {}),
}))

class FallbackDocumentTag {
  id!: string
  organizationId!: string
  tenantId!: string
  slug!: string
  label!: string
  color?: string | null
  description?: string | null
  createdAt: Date = new Date('2026-01-01T00:00:00.000Z')
  updatedAt: Date = new Date('2026-01-01T00:00:00.000Z')
  assignments = new Collection<FallbackDocumentTagAssignment>(this)
}

class FallbackDocumentTagAssignment {
  id!: string
  documentId!: string
  tag!: FallbackDocumentTag
}

const TagSchema = new EntitySchema<FallbackDocumentTag>({
  class: FallbackDocumentTag,
  properties: {
    id: { type: 'string', primary: true },
    organizationId: { type: 'string', fieldName: 'organization_id' },
    tenantId: { type: 'string', fieldName: 'tenant_id' },
    slug: { type: 'string' },
    label: { type: 'string' },
    color: { type: 'string', nullable: true },
    description: { type: 'string', nullable: true },
    createdAt: { type: 'Date', fieldName: 'created_at' },
    updatedAt: { type: 'Date', fieldName: 'updated_at' },
    assignments: { kind: '1:m', entity: () => AssignmentSchema, mappedBy: 'tag' },
  },
})

const AssignmentSchema = new EntitySchema<FallbackDocumentTagAssignment>({
  class: FallbackDocumentTagAssignment,
  properties: {
    id: { type: 'string', primary: true },
    documentId: { type: 'string', fieldName: 'document_id' },
    tag: { kind: 'm:1', entity: () => TagSchema },
  },
})

const listSchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(100),
  })
  .passthrough()

// Deliberately omits `list.entityId` to exercise the plain ORM fallback path.
const route = makeCrudRoute({
  metadata: { GET: { requireAuth: true } },
  orm: {
    entity: FallbackDocumentTag,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: null,
  },
  list: {
    schema: listSchema,
    fields: ['id', 'slug', 'label', 'color', 'description', 'organization_id', 'tenant_id'],
  },
})

const requestUrl = 'http://x/api/sales/tags?page=1&pageSize=100'

describe('CRUD Factory — plain ORM fallback entity serialization for CRUD cache sealing', () => {
  const previousCacheFlag = process.env.ENABLE_CRUD_API_CACHE
  let orm: MikroORM

  beforeAll(async () => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    orm = await MikroORM.init(
      defineConfig({
        entities: [TagSchema, AssignmentSchema],
        dbName: 'test',
        connect: false,
      }),
    )
  })

  afterAll(async () => {
    await orm?.close()
    if (previousCacheFlag === undefined) delete process.env.ENABLE_CRUD_API_CACHE
    else process.env.ENABLE_CRUD_API_CACHE = previousCacheFlag
  })

  beforeEach(() => {
    jest.clearAllMocks()
    sealedStore.clear()
    sealingIssues.length = 0
    ormRows = []
  })

  it('serializes hydrated MikroORM entities with uninitialized @OneToMany Collection and populates sealed CRUD cache', async () => {
    const em = orm.em.fork()
    const tag = em.map(FallbackDocumentTag, {
      id: '11111111-1111-4111-8111-111111111111',
      organization_id: organizationId,
      tenant_id: tenantId,
      slug: 'vip',
      label: 'VIP',
      color: '#ffaa00',
      description: null,
      created_at: new Date('2026-01-01T00:00:00.000Z'),
      updated_at: new Date('2026-01-02T00:00:00.000Z'),
    })
    expect(tag.assignments.isInitialized()).toBe(false)
    ormRows = [tag]

    const firstRes = await route.GET(new Request(requestUrl))
    expect(firstRes.status).toBe(200)
    expect(firstRes.headers.get('x-om-cache')).toBe('miss')
    const firstBody = await firstRes.json()
    expect(firstBody.total).toBe(1)
    expect(firstBody.items).toHaveLength(1)
    expect(firstBody.items[0]).toMatchObject({
      id: '11111111-1111-4111-8111-111111111111',
      slug: 'vip',
      label: 'VIP',
      color: '#ffaa00',
      description: null,
      organizationId,
      tenantId,
    })
    expect(firstBody.items[0]).not.toHaveProperty('assignments')
    expect(sealingIssues).toEqual([])
    expect(cache.set).toHaveBeenCalledTimes(1)
    expect(sealedStore.size).toBe(1)

    const secondRes = await route.GET(new Request(requestUrl))
    expect(secondRes.status).toBe(200)
    expect(secondRes.headers.get('x-om-cache')).toBe('hit')
    expect(findMock).toHaveBeenCalledTimes(1)
    expect(sealingIssues).toEqual([])
    const secondBody = await secondRes.json()
    expect(secondBody).toEqual(firstBody)
  })

  it('serializes hydrated MikroORM entities with initialized bidirectional @OneToMany Collection without circular JSON error', async () => {
    const em = orm.em.fork()
    const tag = em.create(FallbackDocumentTag, {
      id: '22222222-2222-4222-8222-222222222222',
      organizationId,
      tenantId,
      slug: 'priority',
      label: 'Priority',
      color: '#3366ff',
      description: 'High priority order',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-02T00:00:00.000Z'),
    })
    const assignment = em.create(FallbackDocumentTagAssignment, {
      id: '33333333-3333-4333-8333-333333333333',
      documentId: '44444444-4444-4444-8444-444444444444',
      tag,
    })
    tag.assignments.add(assignment)
    ormRows = [tag]

    const res = await route.GET(new Request(requestUrl))
    expect(res.status).toBe(200)
    expect(sealingIssues).toEqual([])
    expect(sealedStore.size).toBe(1)

    const hitRes = await route.GET(new Request(requestUrl))
    expect(hitRes.status).toBe(200)
    expect(hitRes.headers.get('x-om-cache')).toBe('hit')
    expect(sealingIssues).toEqual([])
  })

  it('strips uninitialized Collection and breaks cycles on undecorated instances outside EntityManager', async () => {
    class UndecoratedTag {
      id = '55555555-5555-4555-8555-555555555555'
      organizationId = organizationId
      tenantId = tenantId
      slug = 'raw'
      label = 'Raw'
      color: string | null = null
      description: string | null = null
      assignments = new Collection<{ id: string; tag: UndecoratedTag }>(this, undefined, false)
    }

    const rawTag = new UndecoratedTag()
    ormRows = [rawTag]

    const res = await route.GET(new Request(requestUrl))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items[0]).toMatchObject({
      id: '55555555-5555-4555-8555-555555555555',
      slug: 'raw',
      label: 'Raw',
    })
    expect(body.items[0]).not.toHaveProperty('assignments')
    expect(sealingIssues).toEqual([])
    expect(sealedStore.size).toBe(1)

    // Now test an initialized Collection on an undecorated instance containing a cyclic child.
    sealedStore.clear()
    const rawTagInit = new UndecoratedTag()
    rawTagInit.assignments = new Collection<{ id: string; tag: UndecoratedTag }>(rawTagInit, [{ id: 'a1', tag: rawTagInit }], true)
    ormRows = [rawTagInit]

    const resInit = await route.GET(new Request(requestUrl))
    expect(resInit.status).toBe(200)
    const bodyInit = await resInit.json()
    expect(bodyInit.items[0].assignments).toEqual([{ id: 'a1' }])
    expect(sealingIssues).toEqual([])
    expect(sealedStore.size).toBe(1)
  })
})

/** @jest-environment node */
// Regression coverage for finding #2 in report-high.md: cross-tenant
// write/delete of `AttachmentPartition` via the `attachments.manage` feature.

jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    attachments: { attachment: 'attachments:attachment' },
  },
}))

// Avoid loading MikroORM decorators in tests
jest.mock('@open-mercato/core/modules/attachments/data/entities', () => ({
  Attachment: class Attachment {},
  AttachmentPartition: class AttachmentPartition {},
}))

jest.mock('@open-mercato/core/modules/attachments/lib/partitionEnv', () => ({
  resolvePartitionEnvKey: (_code: string) => null,
}))

jest.mock('@open-mercato/core/modules/attachments/lib/ocrConfig', () => ({
  resolveDefaultAttachmentOcrEnabled: () => true,
}))

type AuthFixture = {
  sub?: string
  tenantId?: string | null
  orgId?: string | null
  isSuperAdmin?: boolean
}

let currentAuth: AuthFixture | null = { sub: 'u1', tenantId: 'tenantA', orgId: 'orgA' }
let currentFeatureContext: {
  organizationId: string | null
  allowedIds?: string[] | null
} | null = null
let currentLocked = false

jest.mock('@open-mercato/core/modules/attachments/lib/partitions', () => ({
  DEFAULT_ATTACHMENT_PARTITIONS: [
    { code: 'privateAttachments' },
    { code: 'productsMedia' },
  ],
  ensureDefaultPartitions: jest.fn(async () => {}),
  sanitizePartitionCode: (input: unknown) =>
    typeof input === 'string' ? input.trim() : null,
  isPartitionSettingsLocked: () => currentLocked,
}))

const mockResolveFeatureCheckContext = jest.fn(async ({ auth }: { auth: AuthFixture | null }) => {
  if (currentFeatureContext) {
    return {
      organizationId: currentFeatureContext.organizationId,
      scope: {
        selectedId: currentFeatureContext.organizationId,
        filterIds: currentFeatureContext.allowedIds ?? null,
        allowedIds: currentFeatureContext.allowedIds ?? null,
        tenantId: auth?.tenantId ?? null,
      },
      allowedOrganizationIds: currentFeatureContext.allowedIds ?? null,
    }
  }
  const orgId = auth?.orgId ?? null
  return {
    organizationId: orgId,
    scope: {
      selectedId: orgId,
      filterIds: orgId ? [orgId] : null,
      allowedIds: orgId ? [orgId] : null,
      tenantId: auth?.tenantId ?? null,
    },
    allowedOrganizationIds: orgId ? [orgId] : null,
  }
})

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: (input: { auth: AuthFixture | null }) => mockResolveFeatureCheckContext(input),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => currentAuth),
}))

type PartitionRow = {
  id: string
  code: string
  title: string
  description?: string | null
  storageDriver: string
  configJson?: Record<string, unknown> | null
  isPublic: boolean
  requiresOcr: boolean
  ocrModel?: string | null
  tenantId: string | null
  organizationId: string | null
  createdAt: Date
  updatedAt: Date
}

type AttachmentRow = {
  partitionCode: string
  tenantId: string | null
  organizationId?: string | null
}

const store: { partitions: PartitionRow[]; attachments: AttachmentRow[] } = {
  partitions: [],
  attachments: [],
}

function matchesFilter(row: PartitionRow, filter: any): boolean {
  if (!filter) return true
  for (const key of Object.keys(filter)) {
    const expected = filter[key]
    if (key === '$or' && Array.isArray(expected)) {
      if (!expected.some((part: any) => matchesFilter(row, part))) return false
      continue
    }
    const actual = (row as any)[key]
    if (expected === null) {
      if (actual !== null && actual !== undefined) return false
    } else if (actual !== expected) {
      return false
    }
  }
  return true
}

const mockEm = {
  find: jest.fn(async (_cls: any, filter: any) =>
    store.partitions.filter((row) => matchesFilter(row, filter)),
  ),
  findOne: jest.fn(async (entity: any, filter: any) => {
    const name = typeof entity?.name === 'string' ? entity.name : ''
    if (name === 'AttachmentPartition' || entity === undefined) {
      return store.partitions.find((row) => matchesFilter(row, filter)) ?? null
    }
    return null
  }),
  count: jest.fn(async (_cls: any, filter: any) =>
    store.attachments.filter((row) => {
      if (filter?.partitionCode && row.partitionCode !== filter.partitionCode) return false
      if (Object.prototype.hasOwnProperty.call(filter ?? {}, 'tenantId')) {
        if (filter.tenantId !== row.tenantId) return false
      }
      if (Object.prototype.hasOwnProperty.call(filter ?? {}, 'organizationId')) {
        if (filter.organizationId !== row.organizationId) return false
      }
      return true
    }).length,
  ),
  create: jest.fn((_cls: any, data: any) => {
    const row: PartitionRow = {
      id: data.id ?? `p-${store.partitions.length + 1}`,
      code: data.code,
      title: data.title,
      description: data.description ?? null,
      storageDriver: data.storageDriver ?? 'local',
      configJson: data.configJson ?? null,
      isPublic: data.isPublic ?? false,
      requiresOcr: data.requiresOcr ?? true,
      ocrModel: data.ocrModel ?? null,
      tenantId: data.tenantId ?? null,
      organizationId: data.organizationId ?? null,
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    store.partitions.push(row)
    return row
  }),
  persist: jest.fn(function persist(this: any) {
    return this
  }),
  remove: jest.fn(function remove(this: any, row: PartitionRow) {
    store.partitions = store.partitions.filter((existing) => existing.id !== row.id)
    return this
  }),
  flush: jest.fn(async () => {}),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (k: string) => (k === 'em' ? mockEm : null),
  }),
}))

function buildRequest(method: string, body: any, search: string = ''): Request {
  const url = `http://test.local/api/attachments/partitions${search}`
  if (method === 'GET' || method === 'DELETE') {
    return new Request(url, { method })
  }
  return new Request(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
}

async function loadHandlers() {
  return import('@open-mercato/core/modules/attachments/api/partitions/route')
}

function resetStore() {
  store.partitions = [
    {
      id: '11111111-1111-4111-8111-111111111111',
      code: 'privateAttachments',
      title: 'Platform Private',
      storageDriver: 'local',
      isPublic: false,
      requiresOcr: true,
      tenantId: null,
      organizationId: null,
      createdAt: new Date('2025-01-01'),
      updatedAt: new Date('2025-01-01'),
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      code: 'tenantAPriv',
      title: 'Tenant A Private',
      storageDriver: 'local',
      isPublic: false,
      requiresOcr: true,
      tenantId: 'tenantA',
      organizationId: 'orgA',
      createdAt: new Date('2025-02-01'),
      updatedAt: new Date('2025-02-01'),
    },
    {
      id: '33333333-3333-4333-8333-333333333333',
      code: 'tenantBPriv',
      title: 'Tenant B Private',
      storageDriver: 'local',
      isPublic: false,
      requiresOcr: true,
      tenantId: 'tenantB',
      organizationId: 'orgB',
      createdAt: new Date('2025-03-01'),
      updatedAt: new Date('2025-03-01'),
    },
  ]
  store.attachments = []
}

describe('attachment partitions API — tenant scoping', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resetStore()
    currentAuth = { sub: 'u1', tenantId: 'tenantA', orgId: 'orgA' }
    currentFeatureContext = null
    currentLocked = false
  })

  it('GET returns platform defaults + own-tenant partitions only', async () => {
    const { GET } = await loadHandlers()
    const res = await GET(buildRequest('GET', null))
    expect(res.status).toBe(200)
    const body = await res.json()
    const codes = body.items.map((it: any) => it.code).sort()
    expect(codes).toEqual(['privateAttachments', 'tenantAPriv'])
  })

  it('GET as superadmin returns every partition', async () => {
    currentAuth = { sub: 'root', tenantId: 'tenantA', orgId: 'orgA', isSuperAdmin: true }
    const { GET } = await loadHandlers()
    const res = await GET(buildRequest('GET', null))
    expect(res.status).toBe(200)
    const body = await res.json()
    const codes = body.items.map((it: any) => it.code).sort()
    expect(codes).toEqual(['privateAttachments', 'tenantAPriv', 'tenantBPriv'])
  })

  it('PUT cross-tenant returns 404 and does not mutate the foreign row', async () => {
    const { PUT } = await loadHandlers()
    const res = await PUT(
      buildRequest('PUT', {
        id: '33333333-3333-4333-8333-333333333333',
        code: 'tenantBPriv',
        title: 'Hijacked',
        isPublic: true,
      }),
    )
    expect(res.status).toBe(404)
    expect(mockEm.flush).not.toHaveBeenCalled()
    const row = store.partitions.find((p) => p.id === '33333333-3333-4333-8333-333333333333')!
    expect(row.title).toBe('Tenant B Private')
    expect(row.isPublic).toBe(false)
  })

  it('PUT on platform default as a tenant admin returns 404', async () => {
    const { PUT } = await loadHandlers()
    const res = await PUT(
      buildRequest('PUT', {
        id: '11111111-1111-4111-8111-111111111111',
        code: 'privateAttachments',
        title: 'Hijacked Default',
      }),
    )
    expect(res.status).toBe(404)
    expect(mockEm.flush).not.toHaveBeenCalled()
    const row = store.partitions.find((p) => p.id === '11111111-1111-4111-8111-111111111111')!
    expect(row.title).toBe('Platform Private')
  })

  it('PUT on platform default as superadmin succeeds', async () => {
    currentAuth = { sub: 'root', tenantId: 'tenantA', orgId: 'orgA', isSuperAdmin: true }
    const { PUT } = await loadHandlers()
    const res = await PUT(
      buildRequest('PUT', {
        id: '11111111-1111-4111-8111-111111111111',
        code: 'privateAttachments',
        title: 'Updated Default',
      }),
    )
    expect(res.status).toBe(200)
    const row = store.partitions.find((p) => p.id === '11111111-1111-4111-8111-111111111111')!
    expect(row.title).toBe('Updated Default')
  })

  it('PUT on own partition succeeds', async () => {
    const { PUT } = await loadHandlers()
    const res = await PUT(
      buildRequest('PUT', {
        id: '22222222-2222-4222-8222-222222222222',
        code: 'tenantAPriv',
        title: 'Renamed',
        isPublic: false,
      }),
    )
    expect(res.status).toBe(200)
    const row = store.partitions.find((p) => p.id === '22222222-2222-4222-8222-222222222222')!
    expect(row.title).toBe('Renamed')
  })

  it('DELETE cross-tenant returns 404 and leaves the foreign row in place', async () => {
    const { DELETE: del } = await loadHandlers()
    const res = await del(buildRequest('DELETE', null, '?id=33333333-3333-4333-8333-333333333333'))
    expect(res.status).toBe(404)
    expect(store.partitions.some((p) => p.id === '33333333-3333-4333-8333-333333333333')).toBe(true)
    expect(mockEm.remove).not.toHaveBeenCalled()
  })

  it('DELETE on own non-default partition succeeds when unused', async () => {
    const { DELETE: del } = await loadHandlers()
    const res = await del(buildRequest('DELETE', null, '?id=22222222-2222-4222-8222-222222222222'))
    expect(res.status).toBe(200)
    expect(store.partitions.some((p) => p.id === '22222222-2222-4222-8222-222222222222')).toBe(false)
  })

  it('DELETE in-use check is scoped to the partition tenant and keeps global codes protected across orgs', async () => {
    store.attachments.push({ partitionCode: 'tenantAPriv', tenantId: 'tenantB', organizationId: 'orgB' })
    const { DELETE: del } = await loadHandlers()
    const res = await del(buildRequest('DELETE', null, '?id=22222222-2222-4222-8222-222222222222'))
    expect(res.status).toBe(200)
    expect(mockEm.count).toHaveBeenCalledWith(
      expect.anything(),
      { partitionCode: 'tenantAPriv', tenantId: 'tenantA' },
    )

    resetStore()
    mockEm.remove.mockClear()
    store.attachments.push({ partitionCode: 'tenantAPriv', tenantId: 'tenantA', organizationId: 'orgB' })
    const blocked = await del(buildRequest('DELETE', null, '?id=22222222-2222-4222-8222-222222222222'))
    expect(blocked.status).toBe(409)
    expect(mockEm.remove).not.toHaveBeenCalled()
  })

  it('DELETE on default partition is still rejected even for own tenant', async () => {
    // Patch the seeded platform default to be tenant-owned to simulate
    // attempting deletion of a default code by tenant.
    const seeded = store.partitions.find((p) => p.id === '11111111-1111-4111-8111-111111111111')!
    seeded.tenantId = 'tenantA'
    seeded.organizationId = 'orgA'
    const { DELETE: del } = await loadHandlers()
    const res = await del(buildRequest('DELETE', null, '?id=11111111-1111-4111-8111-111111111111'))
    expect(res.status).toBe(400)
    expect(mockEm.remove).not.toHaveBeenCalled()
  })

  describe('organization scoping (#10335)', () => {
    const siblingOrgId = '44444444-4444-4444-8444-444444444444'
    const tenantWideId = '55555555-5555-4555-8555-555555555555'
    const partialNullId = '66666666-6666-4666-8666-666666666666'

    beforeEach(() => {
      store.partitions.push(
        {
          id: siblingOrgId,
          code: 'tenantAOrgBPriv',
          title: 'Tenant A Org B Private',
          storageDriver: 'local',
          isPublic: false,
          requiresOcr: true,
          tenantId: 'tenantA',
          organizationId: 'orgB',
          createdAt: new Date('2025-04-01'),
          updatedAt: new Date('2025-04-01'),
        },
        {
          id: tenantWideId,
          code: 'tenantAWide',
          title: 'Tenant A Wide',
          storageDriver: 'local',
          isPublic: false,
          requiresOcr: true,
          tenantId: 'tenantA',
          organizationId: null,
          createdAt: new Date('2025-05-01'),
          updatedAt: new Date('2025-05-01'),
        },
        {
          id: partialNullId,
          code: 'malformedPartial',
          title: 'Malformed Partial Null',
          storageDriver: 'local',
          isPublic: false,
          requiresOcr: true,
          tenantId: null,
          organizationId: 'orgB',
          createdAt: new Date('2025-06-01'),
          updatedAt: new Date('2025-06-01'),
        },
      )
    })

    it('GET omits sibling-organization and malformed partial-null partitions while keeping global and tenant-wide visible', async () => {
      const { GET } = await loadHandlers()
      const res = await GET(buildRequest('GET', null))
      expect(res.status).toBe(200)
      const body = await res.json()
      const codes = body.items.map((it: any) => it.code).sort()
      expect(codes).toEqual(['privateAttachments', 'tenantAPriv', 'tenantAWide'])
    })

    it('PUT and DELETE deny sibling-organization partitions with 404 and scope predicates', async () => {
      const { PUT, DELETE: del } = await loadHandlers()

      const putRes = await PUT(
        buildRequest('PUT', {
          id: siblingOrgId,
          code: 'tenantAOrgBPriv',
          title: 'Cross-Org Hijack',
          isPublic: true,
        }),
      )
      expect(putRes.status).toBe(404)
      expect(mockEm.findOne).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ id: siblingOrgId, tenantId: 'tenantA', organizationId: 'orgA' }),
        undefined,
      )
      expect(mockEm.flush).not.toHaveBeenCalled()
      expect(store.partitions.find((p) => p.id === siblingOrgId)!.title).toBe('Tenant A Org B Private')

      const delRes = await del(buildRequest('DELETE', null, `?id=${siblingOrgId}`))
      expect(delRes.status).toBe(404)
      expect(mockEm.findOne).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ id: siblingOrgId, tenantId: 'tenantA', organizationId: 'orgA' }),
        undefined,
      )
      expect(mockEm.remove).not.toHaveBeenCalled()
      expect(store.partitions.some((p) => p.id === siblingOrgId)).toBe(true)
    })

    it('PUT and DELETE deny tenant-wide and malformed partial-null partitions for ordinary callers', async () => {
      const { PUT, DELETE: del } = await loadHandlers()

      for (const [id, code] of [
        [tenantWideId, 'tenantAWide'],
        [partialNullId, 'malformedPartial'],
      ] as const) {
        const putRes = await PUT(buildRequest('PUT', { id, code, title: 'Unauthorized' }))
        expect(putRes.status).toBe(404)
        const delRes = await del(buildRequest('DELETE', null, `?id=${id}`))
        expect(delRes.status).toBe(404)
      }
      expect(mockEm.flush).not.toHaveBeenCalled()
      expect(mockEm.remove).not.toHaveBeenCalled()
    })

    it('superadmin can manage tenant-wide partitions in own tenant but not malformed partial-null or foreign-tenant rows', async () => {
      currentAuth = { sub: 'root', tenantId: 'tenantA', orgId: 'orgA', isSuperAdmin: true }
      const { PUT, DELETE: del } = await loadHandlers()

      expect((await PUT(buildRequest('PUT', { id: tenantWideId, code: 'tenantAWide', title: 'Updated Wide' }))).status).toBe(200)
      expect((await PUT(buildRequest('PUT', { id: partialNullId, code: 'malformedPartial', title: 'Nope' }))).status).toBe(404)
      expect((await del(buildRequest('DELETE', null, `?id=${partialNullId}`))).status).toBe(404)
      expect((await PUT(buildRequest('PUT', { id: '33333333-3333-4333-8333-333333333333', code: 'tenantBPriv', title: 'Nope' }))).status).toBe(404)
      expect((await del(buildRequest('DELETE', null, '?id=33333333-3333-4333-8333-333333333333'))).status).toBe(404)
    })

    it('missing organizationId for ordinary caller is not a wildcard on GET/POST/PUT/DELETE', async () => {
      currentAuth = { sub: 'u1', tenantId: 'tenantA', orgId: null }
      const { GET, POST, PUT, DELETE: del } = await loadHandlers()

      const listRes = await GET(buildRequest('GET', null))
      expect(listRes.status).toBe(200)
      const listBody = await listRes.json()
      expect(listBody.items.map((it: any) => it.code).sort()).toEqual(['privateAttachments', 'tenantAWide'])

      const postRes = await POST(buildRequest('POST', { code: 'noOrg', title: 'No Org', storageDriver: 'local' }))
      expect(postRes.status).toBe(403)
      expect(mockEm.create).not.toHaveBeenCalled()

      const putRes = await PUT(buildRequest('PUT', { id: '22222222-2222-4222-8222-222222222222', code: 'tenantAPriv', title: 'Nope' }))
      expect(putRes.status).toBe(404)

      const delRes = await del(buildRequest('DELETE', null, '?id=22222222-2222-4222-8222-222222222222'))
      expect(delRes.status).toBe(404)
    })

    it('explicitly denied request scope fails closed on every verb', async () => {
      currentFeatureContext = { organizationId: null, allowedIds: [] }
      const { GET, POST, PUT, DELETE: del } = await loadHandlers()

      expect((await GET(buildRequest('GET', null))).status).toBe(403)
      expect((await POST(buildRequest('POST', { code: 'denied', title: 'Denied', storageDriver: 'local' }))).status).toBe(403)
      expect((await PUT(buildRequest('PUT', { id: '22222222-2222-4222-8222-222222222222', code: 'tenantAPriv', title: 'Denied' }))).status).toBe(404)
      expect((await del(buildRequest('DELETE', null, '?id=22222222-2222-4222-8222-222222222222'))).status).toBe(404)
      expect(mockEm.flush).not.toHaveBeenCalled()
      expect(mockEm.remove).not.toHaveBeenCalled()
    })

    it('fails closed when resolved organizationId is outside allowedIds', async () => {
      currentFeatureContext = { organizationId: 'orgA', allowedIds: ['orgB'] }
      const { GET, POST, PUT, DELETE: del } = await loadHandlers()

      expect((await GET(buildRequest('GET', null))).status).toBe(403)
      expect((await POST(buildRequest('POST', { code: 'deniedOrg', title: 'Denied', storageDriver: 'local' }))).status).toBe(403)
      expect((await PUT(buildRequest('PUT', { id: '22222222-2222-4222-8222-222222222222', code: 'tenantAPriv', title: 'Denied' }))).status).toBe(404)
      expect((await del(buildRequest('DELETE', null, '?id=22222222-2222-4222-8222-222222222222'))).status).toBe(404)
      expect(mockEm.flush).not.toHaveBeenCalled()
      expect(mockEm.remove).not.toHaveBeenCalled()
    })

    it('uses dispatcher-authorized organization from feature check context', async () => {
      currentFeatureContext = { organizationId: 'orgB', allowedIds: ['orgB'] }
      const { GET, PUT } = await loadHandlers()

      const listBody = await (await GET(buildRequest('GET', null))).json()
      expect(listBody.items.map((it: any) => it.code).sort()).toEqual([
        'privateAttachments',
        'tenantAOrgBPriv',
        'tenantAWide',
      ])
      expect((await PUT(buildRequest('PUT', { id: siblingOrgId, code: 'tenantAOrgBPriv', title: 'Updated Org B' }))).status).toBe(200)
      expect((await PUT(buildRequest('PUT', { id: '22222222-2222-4222-8222-222222222222', code: 'tenantAPriv', title: 'Blocked Org A' }))).status).toBe(404)
      expect(mockResolveFeatureCheckContext).toHaveBeenCalledWith(
        expect.objectContaining({ requiredFeatures: ['attachments.manage'] }),
      )
    })

    it('locked partition settings reject writes with 403 before mutating', async () => {
      currentLocked = true
      const { POST, PUT, DELETE: del } = await loadHandlers()

      expect((await POST(buildRequest('POST', { code: 'lockedNew', title: 'Locked', storageDriver: 'local' }))).status).toBe(403)
      expect((await PUT(buildRequest('PUT', { id: '22222222-2222-4222-8222-222222222222', code: 'tenantAPriv', title: 'Locked' }))).status).toBe(403)
      expect((await del(buildRequest('DELETE', null, '?id=22222222-2222-4222-8222-222222222222'))).status).toBe(403)
      expect(mockEm.flush).not.toHaveBeenCalled()
      expect(mockEm.remove).not.toHaveBeenCalled()
    })
  })

  it('POST stamps tenant scope on insert', async () => {
    const { POST } = await loadHandlers()
    const res = await POST(
      buildRequest('POST', {
        code: 'customA',
        title: 'Custom A',
        storageDriver: 'local',
        isPublic: false,
      }),
    )
    expect(res.status).toBe(201)
    const row = store.partitions.find((p) => p.code === 'customA')!
    expect(row.tenantId).toBe('tenantA')
    expect(row.organizationId).toBe('orgA')
  })

  it('Unauthenticated requests are rejected on every verb', async () => {
    currentAuth = null
    const { GET, POST, PUT, DELETE: del } = await loadHandlers()
    const r1 = await GET(buildRequest('GET', null))
    const r2 = await POST(buildRequest('POST', { code: 'c1', title: 't', storageDriver: 'local' }))
    const r3 = await PUT(buildRequest('PUT', { id: '22222222-2222-4222-8222-222222222222', code: 'tenantAPriv', title: 'x' }))
    const r4 = await del(buildRequest('DELETE', null, '?id=22222222-2222-4222-8222-222222222222'))
    for (const r of [r1, r2, r3, r4]) expect(r.status).toBe(401)
  })

  it('Requests without tenantId are rejected even with a sub', async () => {
    currentAuth = { sub: 'u1', tenantId: null }
    const { PUT } = await loadHandlers()
    const res = await PUT(
      buildRequest('PUT', { id: '22222222-2222-4222-8222-222222222222', code: 'tenantAPriv', title: 'x' }),
    )
    expect(res.status).toBe(401)
  })

  // Fresh-install / demo-mode invariant (#2635 review): when the database has
  // ONLY the platform-default partition (tenant_id IS NULL, never per-tenant
  // seeded), the route must:
  //   - show the default to any authenticated tenant user on GET,
  //   - block tenant admins from PUT/DELETE-ing the platform default (404),
  //   - allow superadmin to PUT/DELETE the platform default.
  // No data migration or per-tenant seeding is required for the default to
  // remain reachable.
  describe('fresh install — only platform-default partitions exist', () => {
    beforeEach(() => {
      store.partitions = [
        {
          id: '11111111-1111-4111-8111-111111111111',
          code: 'privateAttachments',
          title: 'Platform Private',
          storageDriver: 'local',
          isPublic: false,
          requiresOcr: true,
          tenantId: null,
          organizationId: null,
          createdAt: new Date('2025-01-01'),
          updatedAt: new Date('2025-01-01'),
        },
      ]
      store.attachments = []
    })

    it('tenant user sees the platform default on GET', async () => {
      const { GET } = await loadHandlers()
      const res = await GET(buildRequest('GET', null))
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.items.map((it: any) => it.code)).toEqual(['privateAttachments'])
    })

    it('tenant admin cannot PUT the platform default (404, row unchanged)', async () => {
      const { PUT } = await loadHandlers()
      const res = await PUT(
        buildRequest('PUT', {
          id: '11111111-1111-4111-8111-111111111111',
          code: 'privateAttachments',
          title: 'Hijacked Default',
        }),
      )
      expect(res.status).toBe(404)
      const row = store.partitions.find((p) => p.id === '11111111-1111-4111-8111-111111111111')!
      expect(row.title).toBe('Platform Private')
    })

    it('tenant admin cannot DELETE the platform default', async () => {
      const { DELETE: del } = await loadHandlers()
      const res = await del(buildRequest('DELETE', null, '?id=11111111-1111-4111-8111-111111111111'))
      // Either 404 (cross-tenant mask) or 400 (default-code allowlist) is
      // acceptable security-wise; both fail-closed and prove the row stays.
      expect([400, 404]).toContain(res.status)
      expect(store.partitions.some((p) => p.id === '11111111-1111-4111-8111-111111111111')).toBe(true)
    })

    it('superadmin can PUT the platform default', async () => {
      currentAuth = { sub: 'root', tenantId: 'tenantA', orgId: 'orgA', isSuperAdmin: true }
      const { PUT } = await loadHandlers()
      const res = await PUT(
        buildRequest('PUT', {
          id: '11111111-1111-4111-8111-111111111111',
          code: 'privateAttachments',
          title: 'Operator-updated default',
        }),
      )
      expect(res.status).toBe(200)
      const row = store.partitions.find((p) => p.id === '11111111-1111-4111-8111-111111111111')!
      expect(row.title).toBe('Operator-updated default')
    })
  })
})

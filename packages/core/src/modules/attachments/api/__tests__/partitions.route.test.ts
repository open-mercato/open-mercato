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

jest.mock('@open-mercato/core/modules/attachments/lib/partitions', () => ({
  DEFAULT_ATTACHMENT_PARTITIONS: [
    { code: 'privateAttachments' },
    { code: 'productsMedia' },
  ],
  FORM_LOGO_PARTITION_CODE: 'formLogos',
  DATA_EXIT_PARTITION_CODE: 'data_exit',
  RESERVED_SYSTEM_PARTITION_CODES: new Set(['formLogos', 'data_exit']),
  ensureDefaultPartitions: jest.fn(async () => {}),
  sanitizePartitionCode: (input: unknown) =>
    typeof input === 'string' ? input.trim() : null,
  isPartitionSettingsLocked: () => false,
}))

jest.mock('@open-mercato/core/modules/attachments/lib/partitionEnv', () => ({
  resolvePartitionEnvKey: (_code: string) => null,
}))

jest.mock('@open-mercato/core/modules/attachments/lib/ocrConfig', () => ({
  resolveDefaultAttachmentOcrEnabled: () => true,
}))

const mockEnqueueDocumentSectionSearch = jest.fn(async (_container: unknown, _input: unknown) => 'section-search-job')

jest.mock('@open-mercato/core/modules/attachments/lib/documentStructure/queue', () => ({
  enqueueDocumentSectionSearch: (container: unknown, input: unknown) => mockEnqueueDocumentSectionSearch(container, input),
}))

const mockReportError = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

type AuthFixture = {
  sub?: string
  tenantId?: string | null
  orgId?: string | null
  isSuperAdmin?: boolean
}

let currentAuth: AuthFixture | null = { sub: 'u1', tenantId: 'tenantA', orgId: 'orgA' }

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
  extractDocumentStructure?: boolean
  indexDocumentSections?: boolean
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
      if (!expected.some((part) => matchesFilter(row, part))) return false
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
      if (filter?.organizationId && filter.organizationId !== row.organizationId) return false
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
      extractDocumentStructure: data.extractDocumentStructure ?? false,
      indexDocumentSections: data.indexDocumentSections ?? false,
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
  execute: jest.fn(async () => []),
  transactional: jest.fn(async (run: (em: unknown) => Promise<unknown>) => run(mockEm)),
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
  })

  it('GET returns platform defaults + own-tenant partitions only', async () => {
    const { GET } = await loadHandlers()
    const res = await GET(buildRequest('GET', null))
    expect(res.status).toBe(200)
    const body = await res.json()
    const codes = body.items.map((it: any) => it.code).sort()
    expect(codes).toEqual(['privateAttachments', 'tenantAPriv'])
  })

  it('omits sibling-organization partitions from reads and refuses their mutations', async () => {
    const siblingPartition = store.partitions[2]
    siblingPartition.tenantId = 'tenantA'
    const { GET, PUT, DELETE } = await loadHandlers()

    const list = await (await GET(buildRequest('GET', null))).json()
    expect(list.items.map((entry: PartitionRow) => entry.id)).not.toContain(siblingPartition.id)
    expect((await PUT(buildRequest('PUT', {
      id: siblingPartition.id, code: siblingPartition.code, title: 'Updated title',
    }))).status).toBe(404)
    expect((await DELETE(buildRequest('DELETE', null, `?id=${siblingPartition.id}`))).status).toBe(404)
    expect(store.partitions).toContain(siblingPartition)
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

  it('DELETE in-use check is scoped to the partition tenant', async () => {
    store.attachments.push({ partitionCode: 'tenantAPriv', tenantId: 'tenantB' })
    const { DELETE: del } = await loadHandlers()
    const res = await del(buildRequest('DELETE', null, '?id=22222222-2222-4222-8222-222222222222'))
    expect(res.status).toBe(200)
    expect(mockEm.count).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ partitionCode: 'tenantAPriv', tenantId: 'tenantA' }),
    )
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

  it('DELETE removes an unused organization-scoped row of a reserved system code', async () => {
    store.partitions.push({
      id: '44444444-4444-4444-8444-444444444444',
      code: 'data_exit',
      title: 'Legacy org data exit',
      storageDriver: 'local',
      isPublic: false,
      requiresOcr: false,
      tenantId: 'tenantA',
      organizationId: 'orgA',
      createdAt: new Date('2025-04-01'),
      updatedAt: new Date('2025-04-01'),
    })
    const { DELETE: del } = await loadHandlers()
    const res = await del(buildRequest('DELETE', null, '?id=44444444-4444-4444-8444-444444444444'))
    expect(res.status).toBe(200)
    expect(store.partitions.some((p) => p.id === '44444444-4444-4444-8444-444444444444')).toBe(false)
  })

  it('DELETE keeps the global row of a reserved system code', async () => {
    currentAuth = { sub: 'admin', tenantId: 'tenantA', orgId: 'orgA', isSuperAdmin: true }
    store.partitions.push({
      id: '55555555-5555-4555-8555-555555555555',
      code: 'data_exit',
      title: 'Data exit archives',
      storageDriver: 'local',
      isPublic: false,
      requiresOcr: false,
      tenantId: null,
      organizationId: null,
      createdAt: new Date('2025-04-01'),
      updatedAt: new Date('2025-04-01'),
    })
    const { DELETE: del } = await loadHandlers()
    const res = await del(buildRequest('DELETE', null, '?id=55555555-5555-4555-8555-555555555555'))
    expect(res.status).toBe(400)
    expect(mockEm.remove).not.toHaveBeenCalled()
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

  it('POST writes declared requirements and library exclusions on the new partition', async () => {
    const { registerAttachmentAccessResolvers } = await import('@open-mercato/core/modules/attachments/lib/access-registry')
    registerAttachmentAccessResolvers([{
      moduleId: 'inbox_ops', resolvers: [],
      protectedTargets: [{
        resolverId: 'inbox_ops.email-attachments', targetPartition: '*',
        targetEntity: 'inbox_ops:inbox_email', listInLibrary: false,
      }],
    }])
    try {
      const { POST } = await loadHandlers()
      const res = await POST(buildRequest('POST', { code: 'inboundMail', title: 'Inbound', storageDriver: 'local' }))
      expect(res.status).toBe(201)
      expect(mockEm.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        code: 'inboundMail',
        accessResolverRequirements: [{ resolverId: 'inbox_ops.email-attachments', targetEntity: 'inbox_ops:inbox_email' }],
        libraryExcludedEntities: ['inbox_ops:inbox_email'],
      }))
    } finally {
      registerAttachmentAccessResolvers([])
    }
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

  describe('document structure flags', () => {
    const ownPartitionId = '22222222-2222-4222-8222-222222222222'

    it('GET returns both flags defaulting to false', async () => {
      const { GET } = await loadHandlers()
      const res = await GET(buildRequest('GET', null))
      const body = await res.json()
      const own = body.items.find((it: any) => it.id === ownPartitionId)
      expect(own.extractDocumentStructure).toBe(false)
      expect(own.indexDocumentSections).toBe(false)
    })

    it('POST persists and returns the flags', async () => {
      const { POST } = await loadHandlers()
      const res = await POST(
        buildRequest('POST', {
          code: 'manuals',
          title: 'Manuals',
          extractDocumentStructure: true,
          indexDocumentSections: true,
        }),
      )
      expect(res.status).toBe(201)
      const body = await res.json()
      expect(body.item.extractDocumentStructure).toBe(true)
      expect(body.item.indexDocumentSections).toBe(true)
      const row = store.partitions.find((p) => p.code === 'manuals')!
      expect(row.extractDocumentStructure).toBe(true)
      expect(row.indexDocumentSections).toBe(true)
    })

    it('POST defaults the flags to false', async () => {
      const { POST } = await loadHandlers()
      const res = await POST(buildRequest('POST', { code: 'plain', title: 'Plain' }))
      expect(res.status).toBe(201)
      const body = await res.json()
      expect(body.item.extractDocumentStructure).toBe(false)
      expect(body.item.indexDocumentSections).toBe(false)
    })

    it('POST rejects section indexing without extraction with a field error', async () => {
      const { POST } = await loadHandlers()
      const res = await POST(
        buildRequest('POST', { code: 'bad', title: 'Bad', indexDocumentSections: true }),
      )
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.fieldErrors.indexDocumentSections).toBeTruthy()
      expect(store.partitions.some((p) => p.code === 'bad')).toBe(false)
    })

    it('PUT updates the flags', async () => {
      const { PUT } = await loadHandlers()
      const res = await PUT(
        buildRequest('PUT', {
          id: ownPartitionId,
          code: 'tenantAPriv',
          title: 'Tenant A Private',
          extractDocumentStructure: true,
          indexDocumentSections: true,
        }),
      )
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.item.extractDocumentStructure).toBe(true)
      expect(body.item.indexDocumentSections).toBe(true)
      const row = store.partitions.find((p) => p.id === ownPartitionId)!
      expect(row.extractDocumentStructure).toBe(true)
      expect(row.indexDocumentSections).toBe(true)
    })

    it('PUT enqueues a partition index sync after the flush when section indexing is enabled', async () => {
      const { PUT } = await loadHandlers()
      const res = await PUT(
        buildRequest('PUT', {
          id: ownPartitionId,
          code: 'tenantAPriv',
          title: 'Tenant A Private',
          extractDocumentStructure: true,
          indexDocumentSections: true,
        }),
      )
      expect(res.status).toBe(200)
      expect(mockEnqueueDocumentSectionSearch).toHaveBeenCalledTimes(1)
      expect(mockEnqueueDocumentSectionSearch).toHaveBeenCalledWith(expect.anything(), {
        mode: 'index',
        tenantId: 'tenantA',
        organizationId: 'orgA',
        partitionCode: 'tenantAPriv',
      })
      expect(mockEm.flush.mock.invocationCallOrder[0]).toBeLessThan(
        mockEnqueueDocumentSectionSearch.mock.invocationCallOrder[0],
      )
    })

    it('PUT enqueues a partition delete sync when section indexing is disabled', async () => {
      const row = store.partitions.find((p) => p.id === ownPartitionId)!
      row.extractDocumentStructure = true
      row.indexDocumentSections = true
      const { PUT } = await loadHandlers()
      const res = await PUT(
        buildRequest('PUT', {
          id: ownPartitionId,
          code: 'tenantAPriv',
          title: 'Tenant A Private',
          indexDocumentSections: false,
        }),
      )
      expect(res.status).toBe(200)
      expect(mockEnqueueDocumentSectionSearch).toHaveBeenCalledWith(expect.anything(), {
        mode: 'delete',
        tenantId: 'tenantA',
        organizationId: 'orgA',
        partitionCode: 'tenantAPriv',
      })
    })

    it('PUT enqueues an all-scope sync for a global partition toggled by a superadmin', async () => {
      currentAuth = { sub: 'root', tenantId: 'tenantA', orgId: 'orgA', isSuperAdmin: true }
      const { PUT } = await loadHandlers()
      const res = await PUT(
        buildRequest('PUT', {
          id: '11111111-1111-4111-8111-111111111111',
          code: 'privateAttachments',
          title: 'Platform Private',
          extractDocumentStructure: true,
          indexDocumentSections: true,
        }),
      )
      expect(res.status).toBe(200)
      expect(mockEnqueueDocumentSectionSearch).toHaveBeenCalledWith(expect.anything(), {
        mode: 'index',
        tenantId: null,
        organizationId: null,
        partitionCode: 'privateAttachments',
      })
    })

    it('PUT does not enqueue a sync when section indexing is unchanged', async () => {
      const row = store.partitions.find((p) => p.id === ownPartitionId)!
      row.extractDocumentStructure = true
      row.indexDocumentSections = true
      const { PUT } = await loadHandlers()
      const renamed = await PUT(buildRequest('PUT', { id: ownPartitionId, code: 'tenantAPriv', title: 'Renamed' }))
      const repeated = await PUT(
        buildRequest('PUT', {
          id: ownPartitionId,
          code: 'tenantAPriv',
          title: 'Renamed again',
          extractDocumentStructure: true,
          indexDocumentSections: true,
        }),
      )
      expect(renamed.status).toBe(200)
      expect(repeated.status).toBe(200)
      expect(mockEnqueueDocumentSectionSearch).not.toHaveBeenCalled()
    })

    it('PUT still succeeds and reports the error when enqueueing the sync fails', async () => {
      mockEnqueueDocumentSectionSearch.mockRejectedValueOnce(new Error('queue down'))
      const { PUT } = await loadHandlers()
      const res = await PUT(
        buildRequest('PUT', {
          id: ownPartitionId,
          code: 'tenantAPriv',
          title: 'Tenant A Private',
          extractDocumentStructure: true,
          indexDocumentSections: true,
        }),
      )
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.item.indexDocumentSections).toBe(true)
      expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), {
        module: 'attachments',
        code: 'attachments.document_structure_search_enqueue_failed',
      })
    })

    it('PUT keeps stored flags when they are omitted', async () => {
      const row = store.partitions.find((p) => p.id === ownPartitionId)!
      row.extractDocumentStructure = true
      row.indexDocumentSections = true
      const { PUT } = await loadHandlers()
      const res = await PUT(
        buildRequest('PUT', { id: ownPartitionId, code: 'tenantAPriv', title: 'Renamed' }),
      )
      expect(res.status).toBe(200)
      expect(row.extractDocumentStructure).toBe(true)
      expect(row.indexDocumentSections).toBe(true)
    })

    it('PUT rejects enabling section indexing while stored extraction is off', async () => {
      const { PUT } = await loadHandlers()
      const res = await PUT(
        buildRequest('PUT', {
          id: ownPartitionId,
          code: 'tenantAPriv',
          title: 'Tenant A Private',
          indexDocumentSections: true,
        }),
      )
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.fieldErrors.indexDocumentSections).toBeTruthy()
      expect(mockEm.flush).not.toHaveBeenCalled()
      const row = store.partitions.find((p) => p.id === ownPartitionId)!
      expect(row.indexDocumentSections ?? false).toBe(false)
    })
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

  it.each(['uploads', 'storage', 'Uploads'])('POST refuses %s, a name of the raw storage routes (409)', async (code) => {
    const { POST } = await loadHandlers()
    const res = await POST(buildRequest('POST', { code, title: 'Files', storageDriver: 'local' }))
    expect(res.status).toBe(409)
    expect(store.partitions.some((partition) => partition.code === code)).toBe(false)
  })

  describe('reserved system partitions (data_exit)', () => {
    const dataExitId = '44444444-4444-4444-8444-444444444444'

    beforeEach(() => {
      store.partitions.push({
        id: dataExitId,
        code: 'data_exit',
        title: 'Data exit archives',
        storageDriver: 'local',
        isPublic: false,
        requiresOcr: false,
        tenantId: null,
        organizationId: null,
        createdAt: new Date('2025-04-01'),
        updatedAt: new Date('2025-04-01'),
      })
    })

    it('POST rejects creating a scoped or global partition with reserved code data_exit (409)', async () => {
      const { POST } = await loadHandlers()
      const res = await POST(
        buildRequest('POST', {
          code: 'data_exit',
          title: 'Shadow Data Exit',
          storageDriver: 'local',
          isPublic: true,
        }),
      )
      expect(res.status).toBe(409)
      expect(store.partitions.filter((p) => p.code === 'data_exit')).toHaveLength(1)
    })

    it('PUT rejects making the data_exit partition public even as superadmin (400)', async () => {
      currentAuth = { sub: 'root', tenantId: 'tenantA', orgId: 'orgA', isSuperAdmin: true }
      const { PUT } = await loadHandlers()
      const res = await PUT(
        buildRequest('PUT', {
          id: dataExitId,
          code: 'data_exit',
          title: 'Data exit archives',
          isPublic: true,
        }),
      )
      expect(res.status).toBe(400)
      expect(mockEm.flush).not.toHaveBeenCalled()
      const row = store.partitions.find((p) => p.id === dataExitId)!
      expect(row.isPublic).toBe(false)
    })

    it('DELETE blocks deleting reserved system partition data_exit even as superadmin (400)', async () => {
      currentAuth = { sub: 'root', tenantId: 'tenantA', orgId: 'orgA', isSuperAdmin: true }
      const { DELETE: del } = await loadHandlers()
      const res = await del(buildRequest('DELETE', null, `?id=${dataExitId}`))
      expect(res.status).toBe(400)
      expect(mockEm.remove).not.toHaveBeenCalled()
      expect(store.partitions.some((p) => p.id === dataExitId)).toBe(true)
    })
  })
})

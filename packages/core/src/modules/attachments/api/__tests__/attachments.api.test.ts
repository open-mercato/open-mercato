/** @jest-environment node */
import { registerAttachmentAccessResolvers } from '@open-mercato/core/modules/attachments/lib/access-registry'
import type { AttachmentAccessResolver } from '@open-mercato/core/modules/attachments/lib/access-types'
import { flushPendingCrudAccessLogs } from '@open-mercato/shared/lib/crud/factory'

jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    attachments: { attachment: 'attachments:attachment' },
    catalog: { catalog_product: 'catalog:catalog_product' },
  },
}))

const partitions = [
  { id: 'p-private', code: 'privateAttachments', title: 'Private', isPublic: false, storageDriver: 'local', requiresOcr: true },
  { id: 'p-products', code: 'productsMedia', title: 'Products', isPublic: true, storageDriver: 'local', requiresOcr: false },
]

const defaultFindOneImpl = async (entity: any, where: any) => {
  if (entity?.name === 'AttachmentPartition') {
    return partitions.find((p) => p.code === where?.code) ?? null
  }
  if (entity?.name === 'CustomFieldDef') {
    return { configJson: { maxAttachmentSizeMb: 0.001, acceptExtensions: ['pdf', 'docx'] } }
  }
  return null
}

function buildUsageKysely(totalSize: number, storageReferenceIds: string[] = ['att-1']) {
  const selectChain: any = {
    select: jest.fn(() => selectChain),
    where: jest.fn(() => selectChain),
    orderBy: jest.fn(() => selectChain),
    forUpdate: jest.fn(() => selectChain),
    executeTakeFirst: jest.fn(async () => ({ total_size: totalSize })),
    execute: jest.fn(async () => storageReferenceIds.map((id) => ({ id }))),
  }
  return {
    selectFrom: jest.fn(() => selectChain),
  }
}

const mockEm = {
  findOne: jest.fn(defaultFindOneImpl),
  create: jest.fn((_cls: any, data: any) => ({ ...data })),
  getRepository: jest.fn(() => ({
    find: jest.fn(async () => partitions),
    create: jest.fn((data: any) => data),
  })),
  persist: jest.fn(function persist(this: any) { return this }),
  remove: jest.fn(function remove(this: any) { return this }),
  flush: jest.fn(async () => {}),
  transactional: jest.fn(async (work: (tx: any) => unknown) => {
    const result = await work(mockEm)
    await mockEm.commit()
    return result
  }),
  find: jest.fn(),
  count: jest.fn(async () => 0),
  getKysely: jest.fn(() => buildUsageKysely(0)),
  begin: jest.fn(async () => {}),
  commit: jest.fn(async () => {}),
  rollback: jest.fn(async () => {}),
}

const defaultFindOneImplementation = mockEm.findOne.getMockImplementation()

const mockDataEngine = {
  setCustomFields: jest.fn(async () => {}),
  markOrmEntityChange: jest.fn(),
  flushOrmEntityChanges: jest.fn(async () => {}),
}

let mockAttachmentQuotaService: any = null
const mockAttachmentQuotaRecoveryScheduler = jest.fn(async () => {})
let mockRateLimiterService: {
  consume: jest.Mock
  trustProxyDepth: number
} | null = null
let mockAccessLogMany: jest.Mock | null = null
const mockCustomerEntity = class CustomerEntity {}
const mockSalesOrder = class SalesOrder {}
const mockUserHasAllFeatures = jest.fn()
let mockDenyOrderRead = false

let mockGrantedFeatures: string[] | null = null

const mockRbacService = {
  loadAcl: jest.fn(async () => ({
    isSuperAdmin: Boolean((mockGetAuthFromRequest() as { isSuperAdmin?: boolean } | null)?.isSuperAdmin),
    organizations: null,
    features: mockGrantedFeatures ?? ['attachments.view', 'attachments.manage', 'example.todos.view', 'example.todos.manage'],
  })),
  getEffectiveFeatures: jest.fn(async () =>
    mockGrantedFeatures ?? [
      'attachments.view',
      'attachments.manage',
      'example.todos.view',
      'example.todos.manage',
    ],
  ),
  userHasAllFeatures: mockUserHasAllFeatures,
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (k: string) => {
      if (k === 'em') return mockEm
      if (k === 'dataEngine') return mockDataEngine
      if (k === 'rbacService') return mockRbacService
      if (k === 'attachmentQuotaService') return mockAttachmentQuotaService
      if (k === 'attachmentQuotaRecoveryScheduler') return mockAttachmentQuotaRecoveryScheduler
      if (k === 'rateLimiterService') return mockRateLimiterService
      if (k === 'accessLogService' && mockAccessLogMany) {
        return { logMany: mockAccessLogMany, log: jest.fn(async () => null) }
      }
      if (k === 'CustomerEntity') return mockCustomerEntity
      if (k === 'SalesOrder') return mockSalesOrder
      if (k === 'attachmentParentFeature.customers') {
        return async (_em: unknown, scope: { recordId: string }, action: 'view' | 'manage') => {
          const rows = await mockEm.find(mockCustomerEntity, { id: { $in: [scope.recordId] } })
          const match = (rows as Array<{ id?: string; kind?: string }>).find((r) => r.id === scope.recordId)
          if (!match) return null
          if (match.kind === 'person') return action === 'manage' ? 'customers.people.manage' : 'customers.people.view'
          if (match.kind === 'company') return action === 'manage' ? 'customers.companies.manage' : 'customers.companies.view'
          return null
        }
      }
      if (k === 'accessScopeQueryHook' && mockDenyOrderRead) {
        return {
          governs: (entityId: string) => entityId === 'sales:sales_order',
          decide: async () => ({ kind: 'deny', reason: 'outside-record-scope' }),
        }
      }
      return null
    },
  }),
}))

const defaultAuth = () => ({ sub: 'user-1', orgId: 'org', tenantId: 't1', roles: ['admin'] })
const mockGetAuthFromRequest = jest.fn(defaultAuth)
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args) }))

// The route derives the active org from the selected-organization scope, not the
// raw auth.orgId (#3765). Default the helper to the auth home org so existing
// tests are unaffected; individual tests override it to a selected org.
type AttachmentAuthStub = { orgId?: string | null }
const mockResolveAttachmentRequestScope = jest.fn(
  async (_container: unknown, auth: AttachmentAuthStub | null | undefined) => ({
    denied: false,
    organizationId: auth?.orgId ?? null,
  }),
)
jest.mock('@open-mercato/core/modules/attachments/lib/requestScope', () => ({
  resolveAttachmentRequestScope: (...args: unknown[]) => mockResolveAttachmentRequestScope(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    t: (_key: string, fallback: string) => fallback,
    translate: (_key: string, fallback: string) => fallback,
  })),
}))

// Avoid touching disk
import { promises as fsp } from 'fs'
jest.spyOn(fsp, 'mkdir').mockResolvedValue(undefined as any)
jest.spyOn(fsp, 'writeFile').mockResolvedValue(undefined as any)
jest.spyOn(fsp, 'rm').mockResolvedValue(undefined as any)

jest.mock('@open-mercato/core/modules/attachments/lib/textExtraction', () => ({
  extractAttachmentContent: jest.fn(),
}))
const mockExtractAttachmentContent = jest.requireMock('@open-mercato/core/modules/attachments/lib/textExtraction')
  .extractAttachmentContent as jest.Mock

jest.mock('@open-mercato/core/modules/attachments/lib/ocrQueue', () => ({
  requestOcrProcessing: jest.fn(async () => {}),
}))
const mockRequestOcrProcessing = jest.requireMock('@open-mercato/core/modules/attachments/lib/ocrQueue')
  .requestOcrProcessing as jest.Mock

jest.mock('@open-mercato/core/modules/attachments/lib/documentStructure/purge', () => ({
  purgeDocumentStructure: jest.fn(async () => ({ extractionCount: 0, sectionCount: 0, indexedSectionIds: [] })),
}))
const mockPurgeDocumentStructure = jest.requireMock('@open-mercato/core/modules/attachments/lib/documentStructure/purge')
  .purgeDocumentStructure as jest.Mock

// Avoid loading MikroORM decorators in tests
jest.mock('@open-mercato/core/modules/attachments/data/entities', () => ({
  Attachment: class Attachment {},
  AttachmentPartition: class AttachmentPartition {},
}))

function fdWith(file: File, extra: Record<string, string> = {}) {
  const fd = new FormData()
  fd.set('entityId', 'example:todo')
  fd.set('recordId', 'r1')
  fd.set('fieldKey', 'attachments')
  for (const [k, v] of Object.entries(extra)) fd.set(k, v)
  fd.set('file', file)
  return fd
}

async function loadHandlers() {
  return import('@open-mercato/core/modules/attachments/api/route')
}

describe('attachments API', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuthFromRequest.mockReset()
    mockGetAuthFromRequest.mockImplementation(defaultAuth)
    mockResolveAttachmentRequestScope.mockReset()
    mockResolveAttachmentRequestScope.mockImplementation(
      async (_container: unknown, auth: AttachmentAuthStub | null | undefined) => ({
        denied: false,
        organizationId: auth?.orgId ?? null,
      }),
    )
    mockEm.findOne.mockReset()
    mockEm.findOne.mockImplementation(defaultFindOneImpl)
    mockEm.find.mockReset()
    mockEm.find.mockResolvedValue([])
    mockEm.count.mockReset()
    mockEm.count.mockResolvedValue(0)
    mockExtractAttachmentContent.mockReset()
    delete process.env.OM_DEFAULT_ATTACHMENT_OCR_ENABLED
    delete process.env.OM_ATTACHMENT_MAX_UPLOAD_MB
    delete process.env.OM_ATTACHMENT_TENANT_QUOTA_MB
    delete process.env.OPENMERCATO_DEFAULT_ATTACHMENT_OCR_ENABLED
    delete process.env.OPENMERCATO_ATTACHMENT_MAX_UPLOAD_MB
    delete process.env.OPENMERCATO_ATTACHMENT_TENANT_QUOTA_MB
    mockEm.getKysely.mockReturnValue(buildUsageKysely(0))
    mockAttachmentQuotaService = null
    mockAttachmentQuotaRecoveryScheduler.mockClear()
    mockRateLimiterService = null
    mockUserHasAllFeatures.mockReset()
    mockGrantedFeatures = null
    mockDenyOrderRead = false
    mockRequestOcrProcessing.mockReset()
    mockRequestOcrProcessing.mockImplementation(async () => {})
    delete process.env.OPENMERCATO_DEFAULT_ATTACHMENT_OCR_ENABLED
    delete process.env.OPENAI_API_KEY
  })

  describe('upload owner authorization', () => {
    const recordId = 'c03a7362-2cd9-4ad2-8639-aaebc1443ecf'
    const scope = { tenantId: 't1', organizationId: 'selected-org' }
    const owners = [
      { entityId: 'customers:customer_entity', kind: 'person', feature: 'customers.people', model: mockCustomerEntity },
      { entityId: 'customers:customer_entity', kind: 'company', feature: 'customers.companies', model: mockCustomerEntity },
      { entityId: 'sales:sales_order', kind: 'order', feature: 'sales.orders', model: mockSalesOrder },
    ]

    beforeEach(() => {
      mockResolveAttachmentRequestScope.mockResolvedValue({ denied: false, organizationId: scope.organizationId })
    })

    it.each(owners)('requires the $kind owner manage feature in the selected organization', async (owner) => {
      const { POST: upload } = await loadHandlers()
      mockEm.find.mockResolvedValue([{ id: recordId, kind: owner.kind }])
      const { authorizeFeatures } = await import('@open-mercato/shared/security/featurePolicy')
      let grantedFeatures = ['attachments.manage', `${owner.feature}.view`]
      mockGrantedFeatures = grantedFeatures
      mockUserHasAllFeatures.mockImplementation(async (_subject: string, required: string[]) =>
        authorizeFeatures(required, { grantedFeatures }),
      )
      const makeRequest = () => new Request('http://x/api/attachments', {
        method: 'POST',
        body: fdWith(new File(['fixture'], 'record.pdf', { type: 'application/pdf' }), { entityId: owner.entityId, recordId }),
      })

      expect((await upload(makeRequest())).status).toBe(403)
      grantedFeatures = ['attachments.manage']
      mockGrantedFeatures = grantedFeatures
      expect((await upload(makeRequest())).status).toBe(403)
      expect(fsp.writeFile).not.toHaveBeenCalled()
      expect(mockEm.persist).not.toHaveBeenCalled()

      grantedFeatures = ['attachments.manage', `${owner.feature}.*`]
      mockGrantedFeatures = grantedFeatures
      expect((await upload(makeRequest())).status).toBe(200)
      expect(mockUserHasAllFeatures).toHaveBeenLastCalledWith('user-1', [`${owner.feature}.manage`], scope)
      expect(mockEm.find).toHaveBeenCalledWith(
        owner.model, { ...scope, id: { $in: [recordId] }, deletedAt: null }, expect.anything(),
      )
      expect(mockEm.persist).toHaveBeenCalledTimes(1)
    })

    it('requires access to every linked owner before writing a library upload', async () => {
      const { POST: upload } = await loadHandlers()
      const personId = 'c03a7362-2cd9-4ad2-8639-aaebc1443ecf'
      const companyId = 'bc678e30-3877-47a2-922b-8bc253029371'
      mockEm.find.mockResolvedValue([{ id: personId, kind: 'person' }, { id: companyId, kind: 'company' }])
      mockUserHasAllFeatures.mockImplementation(async (_subject: string, required: string[]) =>
        required.every((feature) => feature === 'customers.people.manage'),
      )
      const response = await upload(new Request('http://x/api/attachments', {
        method: 'POST',
        body: fdWith(new File(['fixture'], 'record.pdf'), {
          entityId: 'attachments:library',
          assignments: JSON.stringify([
            { type: 'customers:customer_entity', id: personId },
            { type: 'customers:customer_entity', id: companyId },
          ]),
        }),
      }))
      expect(response.status).toBe(403)
      expect(mockUserHasAllFeatures).toHaveBeenCalledWith(
        'user-1', ['customers.people.manage', 'customers.companies.manage'], scope,
      )
      expect(fsp.writeFile).not.toHaveBeenCalled()
      expect(mockEm.persist).not.toHaveBeenCalled()
    })

    it('denies an order outside the owner scope or hidden by the record policy', async () => {
      const { POST: upload } = await loadHandlers()
      mockUserHasAllFeatures.mockResolvedValue(true)
      const makeRequest = () => new Request('http://x/api/attachments', {
        method: 'POST',
        body: fdWith(new File(['fixture'], 'record.pdf'), { entityId: 'sales:sales_order', recordId }),
      })
      expect((await upload(makeRequest())).status).toBe(403)
      mockEm.find.mockResolvedValue([{ id: recordId }])
      mockDenyOrderRead = true
      expect((await upload(makeRequest())).status).toBe(403)
      expect(fsp.writeFile).not.toHaveBeenCalled()
      expect(mockEm.persist).not.toHaveBeenCalled()
    })

    it('denies a malformed primary owner before looking up records or writing bytes', async () => {
      const { POST: upload } = await loadHandlers()
      const blankResponse = await upload(new Request('http://x/api/attachments', {
        method: 'POST',
        body: fdWith(new File(['fixture'], 'record.pdf'), { entityId: 'sales:sales_order', recordId: '  ' }),
      }))
      expect(blankResponse.status).toBe(400)
      const invalidUuidResponse = await upload(new Request('http://x/api/attachments', {
        method: 'POST',
        body: fdWith(new File(['fixture'], 'record.pdf'), { entityId: 'sales:sales_order', recordId: 'not-a-uuid' }),
      }))
      expect(invalidUuidResponse.status).toBe(403)
      expect(mockEm.find).not.toHaveBeenCalled()
      expect(fsp.writeFile).not.toHaveBeenCalled()
    })
  })

  it('rejects uploads when the per-tenant/user rate limit is exceeded', async () => {
    mockRateLimiterService = {
      trustProxyDepth: 0,
      consume: jest.fn(async () => ({
        allowed: false,
        remainingPoints: 0,
        msBeforeNext: 12_000,
        consumedPoints: 30,
      })),
    }
    const { POST: upload } = await loadHandlers()
    const file = new File([new Uint8Array([1, 2, 3])], 'doc.pdf', { type: 'application/pdf' })
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fdWith(file) as any })
    const res = await upload(req)
    expect(res.status).toBe(429)
    expect(mockRateLimiterService.consume).toHaveBeenCalledWith(
      't1:user-1',
      expect.objectContaining({ keyPrefix: 'attachments_upload', points: 100, duration: 60 }),
    )
    expect(mockEm.create).not.toHaveBeenCalled()
  })

  it('rejects disallowed extension', async () => {
    const { POST: upload } = await loadHandlers()
    const file = new File([new Uint8Array([1,2,3])], 'img.png', { type: 'image/png' })
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fdWith(file) as any })
    const res = await upload(req)
    expect(res.status).toBe(400)
    const j = await res.json()
    expect(j.error).toMatch(/not allowed/i)
  })

  it('stores a domain-named PDF with a sanitized filename and a byte-detected MIME type', async () => {
    const { POST: upload } = await loadHandlers()
    const file = new File(['%PDF-1.7\n'], 'offer.shop.com.pdf', { type: 'application/octet-stream' })
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fdWith(file) })
    const res = await upload(req)

    expect(res.status).toBe(200)
    expect((await res.json()).item.fileName).toBe('offer_shop_com.pdf')
    const stored = mockEm.create.mock.calls.find((call) => call[0].name === 'Attachment')?.[1]
    expect(stored).toMatchObject({
      fileName: 'offer_shop_com.pdf',
      mimeType: 'application/pdf',
    })
  })

  it('rejects uploads whose filename has a dangerous double extension like .pdf.exe', async () => {
    const { POST: upload } = await loadHandlers()
    const file = new File([new Uint8Array([1, 2, 3])], 'faktura.pdf.exe', { type: 'application/pdf' })
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fdWith(file, { fieldKey: '' }) as any })
    const res = await upload(req)
    expect(res.status).toBe(400)
    const payload = await res.json()
    expect(payload.error).toMatch(/executable/i)
  })

  it('rejects uploads whose final extension is a known executable type', async () => {
    const { POST: upload } = await loadHandlers()
    const file = new File([new Uint8Array([1, 2, 3])], 'installer.msi', { type: 'application/octet-stream' })
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fdWith(file, { fieldKey: '' }) as any })
    const res = await upload(req)
    expect(res.status).toBe(400)
    const payload = await res.json()
    expect(payload.error).toMatch(/executable/i)
  })

  it('rejects active content uploads even when the client claims a safe image mime type', async () => {
    const { POST: upload } = await loadHandlers()
    const file = new File(
      [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8')],
      'avatar.jpg',
      { type: 'image/jpeg' },
    )
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fdWith(file, { fieldKey: '' }) as any })
    const res = await upload(req)
    expect(res.status).toBe(400)
    const payload = await res.json()
    expect(payload.error).toMatch(/active content/i)
  })

  it('accepts allowed small pdf', async () => {
    const { POST: upload } = await loadHandlers()
    const file = new File([new Uint8Array([1,2,3])], 'doc.pdf', { type: 'application/pdf' })
    const req = new Request('http://x/api/attachments', {
      method: 'POST',
      body: fdWith(file, {
        customFields: JSON.stringify({ altText: 'Product spec' }),
        __openMercatoUpload: JSON.stringify({ principalId: 'victim', tenantId: 'other', organizationId: 'other' }),
      }) as any,
    })
    const res = await upload(req)
    expect(res.status).toBe(200)
    const j = await res.json()
    expect(j?.ok).toBe(true)
    expect(j?.item?.customFields).toEqual({ altText: 'Product spec' })
    const payload = mockEm.create.mock.calls[mockEm.create.mock.calls.length - 1]?.[1]
    expect(payload?.storageMetadata?.assignments).toEqual([{ type: 'example:todo', id: 'r1' }])
    expect(payload?.storageMetadata?.__openMercatoUpload).toEqual({
      principalId: 'user-1',
      tenantId: 't1',
      organizationId: 'org',
    })
    expect(mockDataEngine.setCustomFields).toHaveBeenCalledWith(
      expect.objectContaining({
        entityId: expect.any(String),
        recordId: expect.any(String),
        values: { altText: 'Product spec' },
      }),
    )
  })

  it('fails with 500 and skips side effects when custom-field persistence throws', async () => {
    mockDataEngine.setCustomFields.mockRejectedValueOnce(new Error('cf write failed'))
    const { POST: upload } = await loadHandlers()
    const file = new File([new Uint8Array([1,2,3])], 'doc.pdf', { type: 'application/pdf' })
    const req = new Request('http://x/api/attachments', {
      method: 'POST',
      body: fdWith(file, { customFields: JSON.stringify({ altText: 'Product spec' }) }) as any,
    })
    const res = await upload(req)
    expect(res.status).toBe(500)
    // The attachment row and its custom fields are written inside one transaction
    // so a custom-field failure aborts the whole unit and never emits a created event.
    expect(mockEm.transactional).toHaveBeenCalled()
    expect(mockDataEngine.markOrmEntityChange).not.toHaveBeenCalled()
    expect(fsp.rm).toHaveBeenCalled()
  })

  it('fails closed before storage when quota accounting is unavailable', async () => {
    mockAttachmentQuotaService = {
      recoverExpired: jest.fn(async () => {}),
      reserve: jest.fn(async () => {
        throw Object.assign(new Error('quota accounting unavailable'), { code: 'quota_accounting_unavailable' })
      }),
    }
    const { POST: upload } = await loadHandlers()
    const file = new File([new Uint8Array([1, 2, 3])], 'doc.pdf', { type: 'application/pdf' })
    const res = await upload(new Request('http://x/api/attachments', {
      method: 'POST',
      body: fdWith(file) as any,
    }))

    expect(res.status).toBe(500)
    expect(fsp.writeFile).not.toHaveBeenCalled()
  })

  it('maps a concurrent quota rejection to 413 while the first upload remains active', async () => {
    let pendingBytes = 0
    mockAttachmentQuotaService = {
      recoverExpired: jest.fn(async () => {}),
      reserve: jest.fn(async ({ bytes }: { bytes: number }) => {
        if (pendingBytes + bytes > 3) {
          throw Object.assign(new Error('quota exceeded'), { code: 'quota_exceeded' })
        }
        pendingBytes += bytes
        return {
          id: `reservation-${pendingBytes}`,
          leaseToken: `lease-${pendingBytes}`,
          expiresAt: new Date(Date.now() + 60_000),
        }
      }),
      markStored: jest.fn(async () => {}),
      completeAttachment: jest.fn(async () => { pendingBytes = 0 }),
      release: jest.fn(async () => { pendingBytes = 0 }),
    }

    let releaseFirstWrite!: () => void
    const firstWriteStarted = new Promise<void>((resolve) => {
      ;(fsp.writeFile as jest.Mock).mockImplementationOnce(async () => {
        resolve()
        await new Promise<void>((release) => { releaseFirstWrite = release })
      })
    })
    const { POST: upload } = await loadHandlers()
    const makeRequest = () => new Request('http://x/api/attachments', {
      method: 'POST',
      body: fdWith(new File([new Uint8Array([1, 2, 3])], 'doc.pdf', { type: 'application/pdf' })) as any,
    })

    const first = upload(makeRequest())
    await firstWriteStarted
    const second = upload(makeRequest())
    const secondResponse = await second
    releaseFirstWrite()
    const firstResponse = await first

    expect([firstResponse.status, secondResponse.status].sort()).toEqual([200, 413])
    expect(mockAttachmentQuotaService.reserve).toHaveBeenCalledTimes(2)
  })

  it('rejects files that exceed configured size limit', async () => {
    const { POST: upload } = await loadHandlers()
    const oversized = new Uint8Array(2048)
    const file = new File([oversized], 'doc.pdf', { type: 'application/pdf' })
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fdWith(file) as any })
    const res = await upload(req)
    expect(res.status).toBe(413)
    const payload = await res.json()
    expect(payload.error).toMatch(/exceeds/i)
  })

  it('rejects files that exceed the default global upload limit without field config', async () => {
    const { POST: upload } = await loadHandlers()
    process.env.OM_ATTACHMENT_MAX_UPLOAD_MB = '0.0005'
    const file = new File([new Uint8Array(1024)], 'doc.pdf', { type: 'application/pdf' })
    const fd = new FormData()
    fd.set('entityId', 'example:todo')
    fd.set('recordId', 'r1')
    fd.set('file', file)
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fd as any })
    const res = await upload(req)
    expect(res.status).toBe(413)
    const payload = await res.json()
    expect(payload.error).toMatch(/maximum upload size/i)
  })

  it('rejects an oversized multipart body without a content length before materializing metadata', async () => {
    process.env.OM_ATTACHMENT_MAX_UPLOAD_MB = '0.000001'
    const { POST: upload } = await loadHandlers()
    const boundary = 'oversized-metadata'
    const body = new TextEncoder().encode([
      `--${boundary}\r\nContent-Disposition: form-data; name="entityId"\r\n\r\nexample:todo\r\n`,
      `--${boundary}\r\nContent-Disposition: form-data; name="recordId"\r\n\r\nr1\r\n`,
      `--${boundary}\r\nContent-Disposition: form-data; name="fieldKey"\r\n\r\nattachments\r\n`,
      `--${boundary}\r\nContent-Disposition: form-data; name="customFields"\r\n\r\n`,
      'x'.repeat(1024 * 1024),
      `\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="small.pdf"\r\n`,
      'Content-Type: application/pdf\r\n\r\n\u0001\r\n',
      `--${boundary}--\r\n`,
    ].join(''))
    const req = new Request('http://x/api/attachments', {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body,
    })

    expect(req.headers.get('content-length')).toBeNull()
    const res = await upload(req)

    expect(res.status).toBe(413)
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringMatching(/maximum upload size/i),
    })
  })

  it('rejects uploads that exceed the tenant storage quota', async () => {
    const { POST: upload } = await loadHandlers()
    process.env.OM_ATTACHMENT_TENANT_QUOTA_MB = '0.001'
    mockEm.getKysely.mockReturnValue(buildUsageKysely(1000))
    const file = new File([new Uint8Array(200)], 'doc.pdf', { type: 'application/pdf' })
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fdWith(file) as any })
    const res = await upload(req)
    expect(res.status).toBe(413)
    const payload = await res.json()
    expect(payload.error).toMatch(/quota exceeded/i)
  })

  it('extracts content when partition requires OCR', async () => {
    const { POST: upload } = await loadHandlers()
    mockExtractAttachmentContent.mockResolvedValue('extracted text')
    const file = new File(
      [new Uint8Array([1, 2, 3])],
      'doc.docx',
      { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
    )
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fdWith(file) as any })
    const res = await upload(req)
    expect(res.status).toBe(200)
    expect(mockExtractAttachmentContent).toHaveBeenCalled()
    const payload = mockEm.create.mock.calls.find((call) => call[0].name === 'Attachment')?.[1]
    expect(payload?.content).toBe('extracted text')
  })

  it('skips OCR when partition disables it', async () => {
    const { POST: upload } = await loadHandlers()
    const disabledPartition = { ...partitions[0], requiresOcr: false }
    mockEm.findOne.mockImplementation(async (entity: any, where: any) => {
      if (entity?.name === 'AttachmentPartition') return disabledPartition
      if (entity?.name === 'CustomFieldDef') {
        return { configJson: { maxAttachmentSizeMb: 0.001, acceptExtensions: ['pdf'] } }
      }
      return null
    })
    const file = new File([new Uint8Array([1, 2, 3])], 'doc.pdf', { type: 'application/pdf' })
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fdWith(file) as any })
    const res = await upload(req)
    expect(res.status).toBe(200)
    expect(mockExtractAttachmentContent).not.toHaveBeenCalled()
    const payload = mockEm.create.mock.calls.find((call) => call[0].name === 'Attachment')?.[1]
    expect(payload?.content ?? null).toBeNull()
  })

  it('queues LLM OCR for uploaded PDFs when OpenAI is configured', async () => {
    const { POST: upload } = await loadHandlers()
    process.env.OPENAI_API_KEY = 'test-key'
    mockExtractAttachmentContent.mockResolvedValue('pdf text')
    const file = new File([new Uint8Array([1, 2, 3])], 'doc.pdf', { type: 'application/pdf' })
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fdWith(file) as any })
    const res = await upload(req)
    expect(res.status).toBe(200)
    expect(mockExtractAttachmentContent).not.toHaveBeenCalled()
    expect(mockRequestOcrProcessing).toHaveBeenCalledTimes(1)
  })

  it('falls back to text extraction for uploaded PDFs when OpenAI is missing', async () => {
    const { POST: upload } = await loadHandlers()
    mockExtractAttachmentContent.mockResolvedValue('pdf text')
    const file = new File([new Uint8Array([1, 2, 3])], 'doc.pdf', { type: 'application/pdf' })
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fdWith(file) as any })
    const res = await upload(req)
    expect(res.status).toBe(200)
    expect(mockExtractAttachmentContent).toHaveBeenCalled()
    expect(mockRequestOcrProcessing).not.toHaveBeenCalled()
  })

  it('queues LLM OCR for uploaded images when OpenAI is configured', async () => {
    const { POST: upload } = await loadHandlers()
    process.env.OPENAI_API_KEY = 'test-key'
    mockEm.findOne.mockImplementation(async (entity: any, where: any) => {
      if (entity?.name === 'AttachmentPartition') {
        return partitions.find((p) => p.code === where?.code) ?? null
      }
      if (entity?.name === 'CustomFieldDef') {
        return { configJson: { maxAttachmentSizeMb: 0.001, acceptExtensions: ['png', 'pdf', 'docx'] } }
      }
      return null
    })
    const file = new File([new Uint8Array([1, 2, 3])], 'scan.png', { type: 'image/png' })
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fdWith(file) as any })
    const res = await upload(req)
    expect(res.status).toBe(200)
    expect(mockExtractAttachmentContent).not.toHaveBeenCalled()
    expect(mockRequestOcrProcessing).toHaveBeenCalledTimes(1)
  })

  it('uses env default when partition flag is undefined', async () => {
    const { POST: upload } = await loadHandlers()
    delete process.env.OPENMERCATO_DEFAULT_ATTACHMENT_OCR_ENABLED
    mockExtractAttachmentContent.mockResolvedValue('default text')
    const partitionWithoutFlag = { ...partitions[0] }
    delete (partitionWithoutFlag as any).requiresOcr
    mockEm.findOne.mockImplementation(async (entity: any, where: any) => {
      if (entity?.name === 'AttachmentPartition') return partitionWithoutFlag
      if (entity?.name === 'CustomFieldDef') {
        return { configJson: { maxAttachmentSizeMb: 0.001, acceptExtensions: ['pdf', 'docx'] } }
      }
      return null
    })
    const file = new File(
      [new Uint8Array([1, 2, 3])],
      'doc.docx',
      { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
    )
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fdWith(file) as any })
    const res = await upload(req)
    expect(res.status).toBe(200)
    expect(mockExtractAttachmentContent).toHaveBeenCalled()
  })

  it('applies normalized tags and assignments from form payload', async () => {
    const grantedFeatures = ['attachments.manage', 'example.todos.manage', 'catalog.products.manage']
    mockRbacService.getEffectiveFeatures
      .mockResolvedValueOnce(grantedFeatures)
      .mockResolvedValueOnce(grantedFeatures)
    const { POST: upload } = await loadHandlers()
    const file = new File([new Uint8Array([1, 2, 3])], 'doc.pdf', { type: 'application/pdf' })
    const fd = fdWith(file)
    fd.set('tags', '["primary","primary ",""]')
    fd.set(
      'assignments',
      JSON.stringify([
        { type: 'catalog:catalog_product', id: 'prod-1', href: '/products/1', label: '' },
        { type: 'catalog:catalog_product', id: 'prod-1', href: '/products/1', label: ' Spec Sheet ' },
      ]),
    )
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fd as any })
    const res = await upload(req)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.item.tags).toEqual(['primary'])
    expect(body.item.assignments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'catalog:catalog_product', id: 'prod-1', href: '/products/1', label: 'Spec Sheet' }),
        expect.objectContaining({ type: 'example:todo', id: 'r1' }),
      ]),
    )
  })

  it('rejects explicit uploads to unrelated public partitions', async () => {
    const { POST: upload } = await loadHandlers()
    const file = new File([new Uint8Array([1, 2, 3])], 'doc.pdf', { type: 'application/pdf' })
    const req = new Request(
      'http://x/api/attachments',
      { method: 'POST', body: fdWith(file, { partitionCode: 'productsMedia' }) as any },
    )
    const res = await upload(req)
    expect(res.status).toBe(403)
    const payload = await res.json()
    expect(payload.error).toMatch(/public storage partitions/i)
  })

  it('rejects uploads that target the reserved data_exit partition before storing bytes', async () => {
    const { POST: upload } = await loadHandlers()
    const file = new File([new Uint8Array([1, 2, 3])], 'doc.pdf', { type: 'application/pdf' })
    const req = new Request(
      'http://x/api/attachments',
      { method: 'POST', body: fdWith(file, { partitionCode: 'data_exit' }) as any },
    )
    const res = await upload(req)
    expect(res.status).toBe(400)
    const payload = await res.json()
    expect(payload.error).toMatch(/reserved for system use/i)
  })

  it('rejects uploads targeting the reserved formLogos partition via override or custom field configJson', async () => {
    const { POST: upload } = await loadHandlers()
    const file = new File([new Uint8Array([1, 2, 3])], 'doc.pdf', { type: 'application/pdf' })

    const overrideReq = new Request(
      'http://x/api/attachments',
      { method: 'POST', body: fdWith(file, { partitionCode: 'formLogos' }) as any },
    )
    const overrideRes = await upload(overrideReq)
    expect(overrideRes.status).toBe(400)
    expect((await overrideRes.json()).error).toMatch(/reserved for system use/i)

    mockEm.findOne.mockImplementation(async (entity: any, where: any) => {
      if (entity?.name === 'CustomFieldDef') {
        return { configJson: { partitionCode: 'formLogos', acceptExtensions: ['pdf'] } }
      }
      if (entity?.name === 'AttachmentPartition' && where?.code === 'formLogos') {
        return { id: 'p-form-logos', code: 'formLogos', title: 'Form logos', isPublic: true, storageDriver: 'local', requiresOcr: false }
      }
      return defaultFindOneImpl(entity, where)
    })

    const customFieldReq = new Request(
      'http://x/api/attachments',
      { method: 'POST', body: fdWith(file, { fieldKey: 'logo_attachment' }) as any },
    )
    const customFieldRes = await upload(customFieldReq)
    expect(customFieldRes.status).toBe(400)
    expect((await customFieldRes.json()).error).toMatch(/reserved for system use/i)
    expect(mockEm.findOne).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({
        key: 'logo_attachment',
        deletedAt: null,
        $and: [
          { $or: [{ organizationId: defaultAuth().orgId }, { organizationId: null }] },
          { $or: [{ tenantId: defaultAuth().tenantId }, { tenantId: null }] },
        ],
      }),
      expect.objectContaining({
        orderBy: { tenantId: 'DESC NULLS LAST', organizationId: 'DESC NULLS LAST', updatedAt: 'DESC' },
      }),
    )
  })

  it('lists attachments with sanitized metadata via GET', async () => {
    const { GET: list } = await loadHandlers()
    mockEm.find.mockResolvedValue([
      {
        id: 'att-1',
        entityId: 'example:todo',
        recordId: 'r1',
        organizationId: 'org',
        tenantId: 't1',
        fileName: ' doc.pdf ',
        mimeType: 'application/pdf',
        url: 'http://cdn.local/doc.pdf',
        fileSize: 10,
        createdAt: '2024-01-01T00:00:00.000Z',
        partitionCode: 'privateAttachments',
        storageMetadata: { tags: ['primary', 'primary'], assignments: [{ type: 'catalog.products', id: 'prod-1' }] },
      },
    ])
    const req = new Request('http://x/api/attachments?entityId=example:todo&recordId=r1')
    const res = await list(req)
    expect(res.status).toBe(200)
    const payload = await res.json()
    expect(payload.items).toHaveLength(1)
    expect(payload.items[0]).toEqual(
      expect.objectContaining({
        id: 'att-1',
        mimeType: 'application/pdf',
        tags: ['primary'],
        assignments: [{ type: 'catalog.products', id: 'prod-1' }],
      }),
    )
    expect(payload.items[0].thumbnailUrl).toBeUndefined()
    expect(mockEm.find).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ entityId: 'example:todo', recordId: 'r1' }),
      expect.any(Object),
    )
  })

  it('returns thumbnailUrl only for inline-renderable image attachments via GET', async () => {
    const { GET: list } = await loadHandlers()
    mockEm.find.mockResolvedValue([
      {
        id: 'att-pdf',
        entityId: 'example:todo',
        recordId: 'r1',
        organizationId: 'org',
        tenantId: 't1',
        fileName: 'base-sample.pdf',
        mimeType: 'application/pdf',
        url: '/api/attachments/file/att-pdf',
        fileSize: 120,
        createdAt: '2024-01-01T00:00:00.000Z',
        partitionCode: 'privateAttachments',
        storageMetadata: {},
      },
      {
        id: 'att-svg',
        entityId: 'example:todo',
        recordId: 'r1',
        organizationId: 'org',
        tenantId: 't1',
        fileName: 'vector.svg',
        mimeType: 'image/svg+xml',
        url: '/api/attachments/file/att-svg',
        fileSize: 80,
        createdAt: '2024-01-01T00:00:00.000Z',
        partitionCode: 'privateAttachments',
        storageMetadata: {},
      },
      {
        id: 'att-unknown',
        entityId: 'example:todo',
        recordId: 'r1',
        organizationId: 'org',
        tenantId: 't1',
        fileName: 'notes.bin',
        mimeType: null,
        url: '/api/attachments/file/att-unknown',
        fileSize: 40,
        createdAt: '2024-01-01T00:00:00.000Z',
        partitionCode: 'privateAttachments',
        storageMetadata: {},
      },
      {
        id: 'att-png',
        entityId: 'example:todo',
        recordId: 'r1',
        organizationId: 'org',
        tenantId: 't1',
        fileName: 'photo.png',
        mimeType: 'image/png',
        url: '/api/attachments/file/att-png',
        fileSize: 240,
        createdAt: '2024-01-01T00:00:00.000Z',
        partitionCode: 'privateAttachments',
        storageMetadata: {},
      },
      {
        id: 'att-webp',
        entityId: 'example:todo',
        recordId: 'r1',
        organizationId: 'org',
        tenantId: 't1',
        fileName: 'banner.webp',
        mimeType: 'IMAGE/WEBP',
        url: '/api/attachments/file/att-webp',
        fileSize: 300,
        createdAt: '2024-01-01T00:00:00.000Z',
        partitionCode: 'privateAttachments',
        storageMetadata: {},
      },
    ])

    const req = new Request('http://x/api/attachments?entityId=example:todo&recordId=r1')
    const res = await list(req)
    expect(res.status).toBe(200)
    const payload = await res.json()
    const byId = new Map(payload.items.map((item: { id: string; thumbnailUrl?: string }) => [item.id, item]))
    expect(byId.get('att-pdf')?.thumbnailUrl).toBeUndefined()
    expect(byId.get('att-svg')?.thumbnailUrl).toBeUndefined()
    expect(byId.get('att-unknown')?.thumbnailUrl).toBeUndefined()
    expect(byId.get('att-png')?.thumbnailUrl).toBe('/api/attachments/image/att-png/photo.png?width=320&height=320')
    expect(byId.get('att-webp')?.thumbnailUrl).toBe('/api/attachments/image/att-webp/banner.webp?width=320&height=320')
  })

  it('returns thumbnailUrl only for inline-renderable image uploads via POST', async () => {
    const { POST: upload } = await loadHandlers()

    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34])
    const pdfFile = new File([pdfBytes], 'base-sample.pdf', { type: 'application/pdf' })
    const pdfRes = await upload(new Request('http://x/api/attachments', {
      method: 'POST',
      body: fdWith(pdfFile, { fieldKey: '' }) as any,
    }))
    expect(pdfRes.status).toBe(200)
    const pdfPayload = await pdfRes.json()
    expect(pdfPayload.item.thumbnailUrl).toBeUndefined()

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const pngFile = new File([pngBytes], 'photo.png', { type: 'image/png' })
    const pngRes = await upload(new Request('http://x/api/attachments', {
      method: 'POST',
      body: fdWith(pngFile, { fieldKey: '' }) as any,
    }))
    expect(pngRes.status).toBe(200)
    const pngPayload = await pngRes.json()
    expect(pngPayload.item.thumbnailUrl).toBe(
      `/api/attachments/image/${pngPayload.item.id}/photo.png?width=320&height=320`,
    )
  })

  it('pages with an unclamped offset and echoes the requested page (#5299)', async () => {
    const { GET: list } = await loadHandlers()
    mockEm.count.mockResolvedValue(5)
    const req = new Request('http://x/api/attachments?entityId=example:todo&recordId=r1&page=2&pageSize=2')
    const res = await list(req)
    expect(res.status).toBe(200)
    const payload = await res.json()
    expect(payload).toEqual(expect.objectContaining({ total: 5, page: 2, pageSize: 2, totalPages: 3 }))
    expect(mockEm.find).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ entityId: 'example:todo', recordId: 'r1' }),
      expect.objectContaining({ limit: 2, offset: 2 }),
    )
  })

  it('serves an empty page past the end instead of clamping to the last one (#5299)', async () => {
    const { GET: list } = await loadHandlers()
    // Five records over a page size of two is three pages; page 7 is well past the end.
    mockEm.count.mockResolvedValue(5)
    const req = new Request('http://x/api/attachments?entityId=example:todo&recordId=r1&page=7&pageSize=2')
    const res = await list(req)
    expect(res.status).toBe(200)
    const payload = await res.json()
    expect(payload.items).toEqual([])
    // The echoed page is what the caller asked for, not the clamped last page, so an
    // incremental loader that pages while the page is full terminates instead of
    // being served the last page forever.
    expect(payload).toEqual(expect.objectContaining({ total: 5, page: 7, pageSize: 2, totalPages: 3 }))
    expect(mockEm.find).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ entityId: 'example:todo', recordId: 'r1' }),
      expect.objectContaining({ limit: 2, offset: 12 }),
    )
  })

  it('caps an unpaginated record list at the page-size ceiling (#3816)', async () => {
    const { GET: list } = await loadHandlers()
    mockEm.find.mockResolvedValue([])
    const req = new Request('http://x/api/attachments?entityId=example:todo&recordId=r1')
    const res = await list(req)
    expect(res.status).toBe(200)
    const payload = await res.json()
    expect(payload).toEqual({ items: [] })
    expect(mockEm.count).not.toHaveBeenCalled()
    expect(mockEm.find).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ entityId: 'example:todo', recordId: 'r1' }),
      expect.objectContaining({ limit: 100, orderBy: { createdAt: 'DESC', id: 'DESC' } }),
    )
  })

  it('caps the list when only one of page and pageSize is supplied (#3816)', async () => {
    const { GET: list } = await loadHandlers()
    mockEm.find.mockResolvedValue([])
    for (const query of ['page=3', 'pageSize=5']) {
      mockEm.find.mockClear()
      const res = await list(new Request(`http://x/api/attachments?entityId=example:todo&recordId=r1&${query}`))
      expect(res.status).toBe(200)
      const options = mockEm.find.mock.calls.find(([, filter]) => filter?.entityId === 'example:todo')?.[2] as { limit?: number } | undefined
      expect(typeof options?.limit).toBe('number')
      expect(options!.limit!).toBeLessThanOrEqual(100)
    }
  })

  it('rejects superadmin uploads with no organization selected using a 400 with a clear message instead of a 401 (#3764)', async () => {
    mockGetAuthFromRequest.mockImplementation(() => ({
      orgId: null,
      tenantId: 't1',
      roles: ['superadmin'],
      isSuperAdmin: true,
    }))
    const { POST: upload } = await loadHandlers()
    const file = new File([new Uint8Array([1, 2, 3])], 'doc.pdf', { type: 'application/pdf' })
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fdWith(file) as any })
    const res = await upload(req)
    // A 401 makes the client treat it as session expiry (misleading toast + form reset);
    // a specific organization is required to store the file, so return 400.
    expect(res.status).toBe(400)
    const payload = await res.json()
    expect(payload.error).toMatch(/organization/i)
    expect(mockEm.create).not.toHaveBeenCalled()
  })

  it('still returns 401 for a non-superadmin upload with no organization', async () => {
    mockGetAuthFromRequest.mockImplementation(() => ({
      orgId: null,
      tenantId: 't1',
      roles: ['admin'],
    }))
    const { POST: upload } = await loadHandlers()
    const file = new File([new Uint8Array([1, 2, 3])], 'doc.pdf', { type: 'application/pdf' })
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fdWith(file) as any })
    const res = await upload(req)
    expect(res.status).toBe(401)
  })

  it('lets a superadmin with no organization delete tenant-wide by dropping the org filter (#3764)', async () => {
    mockGetAuthFromRequest.mockImplementation(() => ({
      orgId: null,
      tenantId: 't1',
      roles: ['superadmin'],
      isSuperAdmin: true,
    }))
    mockEm.findOne.mockImplementation(async (entity: any) => {
      if (entity?.name === 'AttachmentPartition') return partitions[0]
      if (entity?.name === 'Attachment') {
        return {
          id: 'att-1',
          entityId: 'attachments:library',
          recordId: 'r1',
          tenantId: 't1',
          organizationId: 'org-owned-by-another-org',
          partitionCode: 'privateAttachments',
          storagePath: null,
        }
      }
      return null
    })
    const { DELETE: remove } = await loadHandlers()
    const req = new Request('http://x/api/attachments?id=att-1', { method: 'DELETE' })
    const res = await remove(req)
    expect(res.status).toBe(200)
    expect(mockEm.findOne).toHaveBeenCalledWith(
      expect.any(Function),
      { id: 'att-1', tenantId: 't1' },
      expect.objectContaining({ refresh: true }),
    )
    expect(mockEm.remove).toHaveBeenCalled()
    expect(mockPurgeDocumentStructure).toHaveBeenCalledWith(
      mockEm,
      { attachmentId: 'att-1', tenantId: 't1', organizationId: 'org-owned-by-another-org' },
      { flush: false },
    )
    expect(mockPurgeDocumentStructure.mock.invocationCallOrder[0]).toBeLessThan(
      mockEm.flush.mock.invocationCallOrder[0],
    )
  })

  describe.each(['legacy', 'strict'])('DELETE with shared stored objects under %s policy', (policy) => {
    const previousPolicy = process.env.OM_ATTACHMENT_STORAGE_POLICY
    beforeEach(() => { process.env.OM_ATTACHMENT_STORAGE_POLICY = policy })
    afterEach(() => {
      if (previousPolicy === undefined) delete process.env.OM_ATTACHMENT_STORAGE_POLICY
      else process.env.OM_ATTACHMENT_STORAGE_POLICY = previousPolicy
    })
    const storedAttachment = {
      id: 'att-1',
      entityId: 'attachments:library',
      recordId: 'r1',
      tenantId: 't1',
      organizationId: 'org',
      partitionCode: 'productsMedia',
      storagePath: 'productsMedia/org/shared.png',
    }

    const storedObjectRemovals = () =>
      (fsp.rm as jest.Mock).mock.calls.filter(([target]) => String(target).endsWith('shared.png'))

    beforeEach(() => {
      mockEm.findOne.mockImplementation(async (entity: any, where: any) => {
        if (entity?.name === 'Attachment') return { ...storedAttachment }
        return defaultFindOneImpl(entity, where)
      })
    })

    it('keeps the stored object while another attachment row still references it', async () => {
      mockEm.getKysely.mockReturnValue(buildUsageKysely(0, ['att-1', 'att-copy']))
      const { DELETE: remove } = await loadHandlers()
      const res = await remove(new Request('http://x/api/attachments?id=att-1', { method: 'DELETE' }))
      expect(res.status).toBe(200)
      expect(mockEm.remove).toHaveBeenCalledWith(expect.objectContaining({ id: 'att-1' }))
      expect(mockEm.commit).toHaveBeenCalledTimes(1)
      expect(storedObjectRemovals()).toHaveLength(0)
    })

    it('deletes the stored object once the last referencing row is removed', async () => {
      mockEm.getKysely.mockReturnValue(buildUsageKysely(0, ['att-1']))
      const { DELETE: remove } = await loadHandlers()
      const res = await remove(new Request('http://x/api/attachments?id=att-1', { method: 'DELETE' }))
      expect(res.status).toBe(200)
      expect(mockEm.remove).toHaveBeenCalledWith(expect.objectContaining({ id: 'att-1' }))
      expect(storedObjectRemovals()).toHaveLength(1)
      const removalCall = (fsp.rm as jest.Mock).mock.calls.findIndex(([target]) => String(target).endsWith('shared.png'))
      expect(mockEm.commit.mock.invocationCallOrder[0])
        .toBeLessThan((fsp.rm as jest.Mock).mock.invocationCallOrder[removalCall])
    })

    it('returns 404 without touching storage when a concurrent delete already removed the row', async () => {
      mockEm.getKysely.mockReturnValue(buildUsageKysely(0, ['att-copy']))
      const { DELETE: remove } = await loadHandlers()
      const res = await remove(new Request('http://x/api/attachments?id=att-1', { method: 'DELETE' }))
      expect(res.status).toBe(404)
      expect(mockEm.remove).not.toHaveBeenCalled()
      expect(fsp.rm).not.toHaveBeenCalled()
      expect(mockDataEngine.flushOrmEntityChanges).not.toHaveBeenCalled()
    })
  })

  it('still returns 401 for a non-superadmin delete with no organization', async () => {
    mockGetAuthFromRequest.mockImplementation(() => ({
      orgId: null,
      tenantId: 't1',
      roles: ['admin'],
    }))
    const { DELETE: remove } = await loadHandlers()
    const req = new Request('http://x/api/attachments?id=att-1', { method: 'DELETE' })
    const res = await remove(req)
    expect(res.status).toBe(401)
    expect(mockPurgeDocumentStructure).not.toHaveBeenCalled()
  })

  it('stores the attachment under the currently selected organization, not the uploader home org (#3765)', async () => {
    const { POST: upload } = await loadHandlers()
    // A multi-org admin switched the header org: auth.orgId stays 'org' (home),
    // but the request scope resolves the selected org.
    mockResolveAttachmentRequestScope.mockResolvedValueOnce({ denied: false, organizationId: 'selected-org' })
    const file = new File([new Uint8Array([1, 2, 3])], 'doc.pdf', { type: 'application/pdf' })
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fdWith(file) as any })
    const res = await upload(req)
    expect(res.status).toBe(200)
    const payload = mockEm.create.mock.calls.find((call) => call[0].name === 'Attachment')?.[1]
    expect(payload?.organizationId).toBe('selected-org')
    expect(payload?.tenantId).toBe('t1')
  })

  it('filters listed attachments by the currently selected organization (#3765)', async () => {
    const { GET: list } = await loadHandlers()
    mockResolveAttachmentRequestScope.mockResolvedValueOnce({ denied: false, organizationId: 'selected-org' })
    mockEm.find.mockResolvedValue([])
    const req = new Request('http://x/api/attachments?entityId=example:todo&recordId=r1')
    const res = await list(req)
    expect(res.status).toBe(200)
    expect(mockEm.find).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ organizationId: 'selected-org' }),
      expect.any(Object),
    )
  })
  describe('strict storage policy', () => {
    const previousPolicy = process.env.OM_ATTACHMENT_STORAGE_POLICY
    beforeEach(() => { process.env.OM_ATTACHMENT_STORAGE_POLICY = 'strict' })
    afterEach(() => {
      if (previousPolicy === undefined) delete process.env.OM_ATTACHMENT_STORAGE_POLICY
      else process.env.OM_ATTACHMENT_STORAGE_POLICY = previousPolicy
    })

    it.each([
      ['null driver', { storageDriver: null, configJson: {} }, 'driver_missing'],
      ['unknown driver', { storageDriver: 'unregistered', configJson: {} }, 'unknown_driver'],
      ['malformed configuration', { storageDriver: 'local', configJson: ['secret-sentinel'] }, 'invalid_config'],
    ])('rejects upload with %s before writing files', async (_description, invalid, reason) => {
      mockEm.findOne.mockImplementation(async (entity: { name?: string }, where: Record<string, unknown>) => {
        if (entity.name === 'AttachmentPartition') return { ...partitions[0], ...invalid }
        return defaultFindOneImpl(entity, where)
      })
      const { POST } = await loadHandlers()
      const response = await POST(new Request('http://x/api/attachments', {
        method: 'POST', body: fdWith(new File(['bytes'], 'proof.pdf', { type: 'application/pdf' })),
      }))
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({
        error: 'Attachment storage configuration is unavailable.',
        code: 'ATTACHMENT_STORAGE_CONFIGURATION_INVALID', reason,
      })
      expect(fsp.writeFile).not.toHaveBeenCalled()
      expect(mockEm.create).not.toHaveBeenCalled()
    })

    it('does not replace a missing requested partition with the default local partition', async () => {
      const { POST } = await loadHandlers()
      const response = await POST(new Request('http://x/api/attachments', {
        method: 'POST', body: fdWith(new File(['bytes'], 'proof.pdf', { type: 'application/pdf' }), {
          partitionCode: 'missing-partition',
        }),
      }))
      expect(response.status).toBe(503)
      expect(await response.json()).toMatchObject({ reason: 'partition_missing' })
      expect(fsp.writeFile).not.toHaveBeenCalled()
      expect(mockEm.persist).not.toHaveBeenCalled()
    })

    it.each([
      { referenceIds: ['protected'] },
      { referenceIds: ['protected', 'attachment-copy'] },
    ])('retains metadata and bytes when deletion configuration is rejected with references $referenceIds', async ({ referenceIds }) => {
      mockEm.getKysely.mockReturnValue(buildUsageKysely(0, referenceIds))
      mockEm.findOne.mockImplementation(async (entity: { name?: string }) => entity.name === 'Attachment'
        ? { id: 'protected', entityId: 'attachments:library', recordId: 'r1', tenantId: 't1', organizationId: 'org', partitionCode: 'privateAttachments', storagePath: 'private/file' }
        : { ...partitions[0], storageDriver: 'unregistered' })
      const { DELETE } = await loadHandlers()
      const response = await DELETE(new Request('http://x/api/attachments?id=protected', { method: 'DELETE' }))
      expect(response.status).toBe(503)
      expect(await response.json()).toMatchObject({ reason: 'unknown_driver' })
      expect(mockEm.remove).not.toHaveBeenCalled()
      expect(mockEm.flush).not.toHaveBeenCalled()
      expect(mockEm.begin).not.toHaveBeenCalled()
      expect(mockEm.commit).not.toHaveBeenCalled()
      expect(fsp.rm).not.toHaveBeenCalled()
    })

    it('routes a valid registered provider upload through the real factory', async () => {
      const { registerExternalStorageDriver } = await import('../../lib/drivers/driverFactory')
      const { registerStorageDriverValidator } = await import('../../lib/drivers/storageValidation')
      const store = jest.fn(async () => ({ storagePath: 'provider/proof.pdf' }))
      const construct = jest.fn(() => ({
        key: 'route-proof', store,
        read: async () => ({ buffer: Buffer.from('bytes') }),
        delete: async () => undefined,
        toLocalPath: async () => ({ filePath: '/unused', cleanup: async () => undefined }),
      }))
      registerExternalStorageDriver('route-proof', construct)
      const validate = jest.fn(({ config }: { config: Readonly<Record<string, unknown>> }) => config.bucket === 'valid')
      const unregister = registerStorageDriverValidator('route-proof', validate)
      mockEm.findOne.mockImplementation(async (entity: { name?: string }, where: Record<string, unknown>) => entity.name === 'AttachmentPartition'
        ? { ...partitions[0], storageDriver: 'route-proof', configJson: { bucket: 'valid' }, requiresOcr: false }
        : defaultFindOneImpl(entity, where))
      try {
        const { POST } = await loadHandlers()
        const response = await POST(new Request('http://x/api/attachments', {
          method: 'POST', body: fdWith(new File(['bytes'], 'proof.pdf', { type: 'application/pdf' })),
        }))
        expect(response.status).toBe(200)
        expect(construct).toHaveBeenCalledTimes(1)
        expect(store).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't1', orgId: 'org' }))
        expect(validate).toHaveBeenCalledWith(expect.objectContaining({ scope: { tenantId: 't1', organizationId: 'org' } }))
        expect(fsp.writeFile).not.toHaveBeenCalled()
      } finally {
        unregister()
      }
    })
  })

  // Owning modules (e.g. `documents`) deny an attach to a protected owner the
  // caller cannot edit by registering a resolver in their own
  // `data/attachment-access.ts` (the #6726/#6829 owner-access framework).
  // These tests exercise the generic upload route's side of that contract —
  // running `action: 'create'` against the normalized owner and every
  // assignment before any quota reservation or storage write — without
  // importing `documents`, using a fixture resolver the same way
  // `owner-access.mutations.test.ts` does (#8891). Nested inside the outer
  // describe so the shared `beforeEach` (mock reset) applies here too.
  describe('owner-access wiring for uploads (#8891)', () => {
  afterEach(() => {
    registerAttachmentAccessResolvers([])
  })

  it('blocks an upload to a protected owner before any quota reservation or storage write', async () => {
    const denyResolver: AttachmentAccessResolver = {
      id: 'test.deny-documents-owner',
      targetPartition: '*',
      targetEntity: 'documents:document',
      actions: ['create'],
      async resolve() {
        return { ok: false, status: 403, reason: 'test_denied' }
      },
    }
    registerAttachmentAccessResolvers([{ moduleId: 'test', resolvers: [denyResolver] }])

    const { POST: upload } = await loadHandlers()
    const file = new File([new Uint8Array([1, 2, 3])], 'doc.pdf', { type: 'application/pdf' })
    const fd = fdWith(file)
    fd.set('entityId', 'documents:document')
    fd.set('recordId', 'doc-1')
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fd as any })
    const res = await upload(req)

    expect(res.status).toBe(403)
    expect(mockEm.create).not.toHaveBeenCalled()
    expect(fsp.writeFile).not.toHaveBeenCalled()
  })

  it('denies at the commit boundary when owner access is revoked after storage completes, and fully compensates (#8975)', async () => {
    let calls = 0
    const revokeMidFlightResolver: AttachmentAccessResolver = {
      id: 'test.revoke-mid-flight',
      targetPartition: '*',
      targetEntity: 'documents:document',
      actions: ['create'],
      async resolve() {
        calls += 1
        // Approve the pre-storage check, then deny the commit-boundary recheck —
        // simulating the owner's access being revoked/archived while storage/OCR
        // was in flight (#8891 review finding).
        if (calls === 1) return { ok: true }
        return { ok: false, status: 404, reason: 'revoked_mid_flight' }
      },
    }
    registerAttachmentAccessResolvers([{ moduleId: 'test', resolvers: [revokeMidFlightResolver] }])

    mockAttachmentQuotaService = {
      recoverExpired: jest.fn(async () => {}),
      reserve: jest.fn(async () => ({
        id: 'reservation-1',
        leaseToken: 'lease-1',
        expiresAt: new Date(Date.now() + 60_000),
      })),
      beginStorage: jest.fn(async () => {}),
      markStored: jest.fn(async () => {}),
      completeAttachment: jest.fn(async () => {}),
      release: jest.fn(async () => {}),
    }

    const { POST: upload } = await loadHandlers()
    const file = new File([new Uint8Array([1, 2, 3])], 'doc.pdf', { type: 'application/pdf' })
    const fd = fdWith(file)
    fd.set('entityId', 'documents:document')
    fd.set('recordId', 'doc-1')
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fd as any })
    const res = await upload(req)

    expect(res.status).toBe(404)
    expect(calls).toBe(2)
    // Storage already ran under the (then-valid) pre-storage approval...
    expect(fsp.writeFile).toHaveBeenCalled()
    // ...but the commit-boundary recheck denied before the attachment row was flushed.
    expect(mockEm.flush).not.toHaveBeenCalled()
    expect(mockDataEngine.markOrmEntityChange).not.toHaveBeenCalled()
    // Compensation: the stored object is removed and the quota reservation released,
    // never completed.
    expect(fsp.rm).toHaveBeenCalled()
    expect(mockAttachmentQuotaService.completeAttachment).not.toHaveBeenCalled()
    expect(mockAttachmentQuotaService.release).toHaveBeenCalledWith('reservation-1', 'lease-1')
  })

  it('does not authorize a create action against a resolver that opted out of it', async () => {
    const readOnlyResolver: AttachmentAccessResolver = {
      id: 'test.read-only-owner',
      targetPartition: '*',
      targetEntity: 'documents:document',
      actions: ['read'],
      resolve: jest.fn(async () => ({ ok: false as const, status: 403 as const, reason: 'test_denied' })),
    }
    registerAttachmentAccessResolvers([{ moduleId: 'test', resolvers: [readOnlyResolver] }])

    const { POST: upload } = await loadHandlers()
    const file = new File([new Uint8Array([1, 2, 3])], 'doc.pdf', { type: 'application/pdf' })
    const fd = fdWith(file)
    fd.set('entityId', 'documents:document')
    fd.set('recordId', 'doc-1')
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fd as any })
    const res = await upload(req)

    // The read-only resolver is never consulted for 'create'. With no resolver
    // owning the upload action, the owner falls back to the parent-entity
    // policy (#11942), which fails closed for an unregistered owner type.
    expect(readOnlyResolver.resolve).not.toHaveBeenCalled()
    expect(res.status).toBe(403)
    expect(fsp.writeFile).not.toHaveBeenCalled()
  })

  it('passes the normalized primary owner and merged assignments as targets to registered resolvers', async () => {
    const seenTargets: unknown[] = []
    const recordingResolver: AttachmentAccessResolver = {
      id: 'test.record-targets',
      targetPartition: '*',
      targetEntity: 'catalog.products',
      actions: ['create'],
      async resolve(input) {
        seenTargets.push(input.targets)
        return { ok: true }
      },
    }
    registerAttachmentAccessResolvers([{ moduleId: 'test', resolvers: [recordingResolver] }])

    const { POST: upload } = await loadHandlers()
    const file = new File([new Uint8Array([1, 2, 3])], 'doc.pdf', { type: 'application/pdf' })
    const fd = fdWith(file)
    fd.set('assignments', JSON.stringify([{ type: 'catalog.products', id: 'prod-1' }]))
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fd as any })
    const res = await upload(req)

    expect(res.status).toBe(200)
    // Called twice: the pre-storage check, then the commit-boundary recheck
    // (#8975) — both must see the identical normalized owner set.
    expect(seenTargets).toHaveLength(2)
    for (const targets of seenTargets) {
      expect(targets).toEqual(
        expect.arrayContaining([
          { entityId: 'example:todo', recordId: 'r1', origin: 'primary' },
          { entityId: 'catalog.products', recordId: 'prod-1', origin: 'assignment' },
        ]),
      )
    }
  })

  it('still succeeds when every registered resolver approves the upload', async () => {
    const approveResolver: AttachmentAccessResolver = {
      id: 'test.approve',
      targetPartition: '*',
      targetEntity: 'documents:document',
      actions: ['create'],
      async resolve() {
        return { ok: true }
      },
    }
    registerAttachmentAccessResolvers([{ moduleId: 'test', resolvers: [approveResolver] }])

    const { POST: upload } = await loadHandlers()
    const file = new File([new Uint8Array([1, 2, 3])], 'doc.pdf', { type: 'application/pdf' })
    const fd = fdWith(file)
    fd.set('entityId', 'documents:document')
    fd.set('recordId', 'doc-1')
    const req = new Request('http://x/api/attachments', { method: 'POST', body: fd as any })
    const res = await upload(req)
    expect(res.status).toBe(200)
  })
  })

  describe('GET parent-entity authorization (GHSA-w32x-583w-gx4c)', () => {
    it('returns 403 when caller has attachments.view but lacks the parent module feature (sync_excel:upload)', async () => {
      mockRbacService.getEffectiveFeatures.mockResolvedValueOnce(['attachments.view'])
      const { GET: list } = await loadHandlers()
      const res = await list(new Request('http://x/api/attachments?entityId=sync_excel:upload&recordId=upload-1'))
      expect(res.status).toBe(403)
      expect(mockEm.find).not.toHaveBeenCalled()
    })

    it('returns 403 when caller has attachments.view but lacks sales invoice permissions', async () => {
      mockRbacService.getEffectiveFeatures.mockResolvedValueOnce(['attachments.view'])
      const { GET: list } = await loadHandlers()
      const res = await list(new Request('http://x/api/attachments?entityId=sales:sales_invoice&recordId=inv-1'))
      expect(res.status).toBe(403)
      expect(mockEm.find).not.toHaveBeenCalled()
    })

    it('fails closed with 403 for unregistered entity types', async () => {
      mockRbacService.getEffectiveFeatures.mockResolvedValueOnce(['attachments.view', 'attachments.manage'])
      const { GET: list } = await loadHandlers()
      const res = await list(new Request('http://x/api/attachments?entityId=unknown_mod:secret&recordId=rec-1'))
      expect(res.status).toBe(403)
      expect(mockEm.find).not.toHaveBeenCalled()
    })
  })

  describe('GET cross-organization reads under All organizations (#14717)', () => {
    const productAttachmentInOrgB = {
      id: 'att-org-b',
      entityId: 'catalog:catalog_product',
      recordId: 'prod-org-b',
      organizationId: 'org-b',
      tenantId: 't1',
      fileName: 'product-photo.png',
      mimeType: 'image/png',
      url: '/api/attachments/file/att-org-b',
      fileSize: 512,
      createdAt: '2026-01-01T00:00:00.000Z',
      partitionCode: 'productsMedia',
      storageMetadata: {},
    }

    it('lists another organization product attachments when All organizations is selected by a non-superadmin tenant admin', async () => {
      mockGrantedFeatures = ['attachments.view', 'catalog.products.view']
      mockResolveAttachmentRequestScope.mockResolvedValueOnce({
        denied: false,
        organizationId: 'org-home',
        organizationIds: null,
      })
      mockEm.find.mockImplementation(async (entity: { name?: string }) => {
        if (entity?.name === 'AttachmentPartition') return partitions
        if (entity?.name === 'Attachment') return [productAttachmentInOrgB]
        return []
      })

      const { GET: list } = await loadHandlers()
      const res = await list(
        new Request('http://x/api/attachments?entityId=catalog:catalog_product&recordId=prod-org-b'),
      )

      expect(res.status).toBe(200)
      const payload = await res.json()
      expect(payload.items).toHaveLength(1)
      expect(payload.items[0]).toEqual(
        expect.objectContaining({
          id: 'att-org-b',
          fileName: 'product-photo.png',
          thumbnailUrl: '/api/attachments/image/att-org-b/product-photo.png?width=320&height=320',
        }),
      )
      const attachmentCall = mockEm.find.mock.calls.find(([entity]) => entity?.name === 'Attachment')
      expect(attachmentCall?.[1]).toEqual({
        entityId: 'catalog:catalog_product',
        recordId: 'prod-org-b',
        tenantId: 't1',
        organizationId: { $ne: null },
      })
      expect(mockRbacService.loadAcl).toHaveBeenCalledWith('user-1', {
        tenantId: 't1',
        organizationId: 'org-b',
      })
    })

    it('filters out another organization attachments when live RBAC lacks the parent feature in that organization', async () => {
      mockResolveAttachmentRequestScope.mockResolvedValueOnce({
        denied: false,
        organizationId: 'org-home',
        organizationIds: null,
      })
      mockRbacService.getEffectiveFeatures
        .mockResolvedValueOnce(['attachments.view', 'catalog.products.view'])
        .mockResolvedValueOnce(['attachments.view'])
      mockEm.find.mockImplementation(async (entity: { name?: string }) => {
        if (entity?.name === 'AttachmentPartition') return partitions
        if (entity?.name === 'Attachment') return [productAttachmentInOrgB]
        return []
      })

      const { GET: list } = await loadHandlers()
      const res = await list(
        new Request('http://x/api/attachments?entityId=catalog:catalog_product&recordId=prod-org-b'),
      )

      expect(res.status).toBe(200)
      const payload = await res.json()
      expect(payload.items).toEqual([])
    })

    it('uses $in filter for bounded multi-organization read scopes', async () => {
      mockGrantedFeatures = ['attachments.view', 'catalog.products.view']
      mockResolveAttachmentRequestScope.mockResolvedValueOnce({
        denied: false,
        organizationId: 'org-home',
        organizationIds: ['org-home', 'org-b'],
      })
      mockEm.find.mockImplementation(async (entity: { name?: string }) => {
        if (entity?.name === 'AttachmentPartition') return partitions
        if (entity?.name === 'Attachment') return [productAttachmentInOrgB]
        return []
      })

      const { GET: list } = await loadHandlers()
      const res = await list(
        new Request('http://x/api/attachments?entityId=catalog:catalog_product&recordId=prod-org-b'),
      )

      expect(res.status).toBe(200)
      const payload = await res.json()
      expect(payload.items.map((item: { id: string }) => item.id)).toEqual(['att-org-b'])
      const attachmentCall = mockEm.find.mock.calls.find(([entity]) => entity?.name === 'Attachment')
      expect(attachmentCall?.[1]).toEqual({
        entityId: 'catalog:catalog_product',
        recordId: 'prod-org-b',
        tenantId: 't1',
        organizationId: { $in: ['org-home', 'org-b'] },
      })
    })

    it('preserves tenant-wide listing without an organization filter for a superadmin under All organizations', async () => {
      mockGetAuthFromRequest.mockImplementation(() => ({
        sub: 'super-1',
        orgId: null,
        tenantId: 't1',
        roles: ['superadmin'],
        isSuperAdmin: true,
      }))
      mockResolveAttachmentRequestScope.mockResolvedValueOnce({
        denied: false,
        organizationId: null,
        organizationIds: null,
      })
      mockEm.find.mockImplementation(async (entity: { name?: string }) => {
        if (entity?.name === 'AttachmentPartition') return partitions
        if (entity?.name === 'Attachment') return [productAttachmentInOrgB]
        return []
      })

      const { GET: list } = await loadHandlers()
      const res = await list(
        new Request('http://x/api/attachments?entityId=catalog:catalog_product&recordId=prod-org-b'),
      )

      expect(res.status).toBe(200)
      const payload = await res.json()
      expect(payload.items.map((item: { id: string }) => item.id)).toEqual(['att-org-b'])
      const attachmentCall = mockEm.find.mock.calls.find(([entity]) => entity?.name === 'Attachment')
      expect(attachmentCall?.[1]).toEqual({
        entityId: 'catalog:catalog_product',
        recordId: 'prod-org-b',
        tenantId: 't1',
      })
    })

    it('attributes read:list access logs to the accessed attachment organization under All organizations', async () => {
      mockGrantedFeatures = ['attachments.view', 'catalog.products.view']
      mockAccessLogMany = jest.fn(async () => 1)
      try {
        mockResolveAttachmentRequestScope.mockResolvedValueOnce({
          denied: false,
          organizationId: 'org-home',
          organizationIds: null,
        })
        mockEm.find.mockImplementation(async (entity: { name?: string }) => {
          if (entity?.name === 'AttachmentPartition') return partitions
          if (entity?.name === 'Attachment') return [productAttachmentInOrgB]
          return []
        })

        const { GET: list } = await loadHandlers()
        const res = await list(
          new Request('http://x/api/attachments?entityId=catalog:catalog_product&recordId=prod-org-b'),
        )
        await flushPendingCrudAccessLogs()

        expect(res.status).toBe(200)
        expect(mockAccessLogMany).toHaveBeenCalledWith([
          expect.objectContaining({
            tenantId: 't1',
            organizationId: 'org-b',
            resourceId: 'att-org-b',
            accessType: 'read:list',
          }),
        ])

        mockAccessLogMany.mockClear()
        mockResolveAttachmentRequestScope.mockResolvedValueOnce({
          denied: false,
          organizationId: 'org-home',
          organizationIds: null,
        })
        mockEm.find.mockImplementation(async (entity: { name?: string }) => {
          if (entity?.name === 'AttachmentPartition') return partitions
          if (entity?.name === 'Attachment') {
            return [
              productAttachmentInOrgB,
              { ...productAttachmentInOrgB, id: 'att-org-c', organizationId: 'org-c' },
            ]
          }
          return []
        })

        const multiOrgRes = await list(
          new Request('http://x/api/attachments?entityId=catalog:catalog_product&recordId=prod-org-b'),
        )
        await flushPendingCrudAccessLogs()

        expect(multiOrgRes.status).toBe(200)
        expect(mockAccessLogMany).toHaveBeenCalledWith([
          expect.objectContaining({ tenantId: 't1', organizationId: null, resourceId: 'att-org-b', accessType: 'read:list' }),
          expect.objectContaining({ tenantId: 't1', organizationId: null, resourceId: 'att-org-c', accessType: 'read:list' }),
        ])
      } finally {
        mockAccessLogMany = null
      }
    })
  })

})

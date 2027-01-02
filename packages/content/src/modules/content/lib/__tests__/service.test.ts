import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import invalidateCacheOnPublish from '../../subscribers/legal-document-cache-invalidation'
import { LegalDocument } from '../../data/entities'
import { computeLegalDocumentContentHash } from '../contentHash'
import { LegalDocumentService, pickLocaleEntry } from '../service'

const emitContentEventMock = jest.fn(async () => undefined)
jest.mock('../../events', () => ({
  emitContentEvent: (...args: unknown[]) => emitContentEventMock(...args),
}))

function createMockCache() {
  const store = new Map<string, unknown>()
  return {
    store,
    get: jest.fn(async (key: string) => store.get(key) ?? null),
    set: jest.fn(async (key: string, value: unknown) => {
      store.set(key, value)
    }),
    delete: jest.fn(async (key: string) => {
      store.delete(key)
    }),
    deleteByTags: jest.fn(async () => {
      store.clear()
      return 1
    }),
  }
}

describe('LegalDocumentService', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('picks locale in order: exact requested -> base language -> en -> first available', () => {
    const locales = {
      de: { title: 'Datenschutz', markdown: 'DE' },
      en: { title: 'Privacy', markdown: 'EN' },
      pl: { title: 'Prywatnosc', markdown: 'PL' },
    }
    expect(pickLocaleEntry(locales, 'pl')?.locale).toBe('pl')
    expect(pickLocaleEntry(locales, 'pl-PL')?.locale).toBe('pl')
    expect(pickLocaleEntry(locales, 'fr')?.locale).toBe('en')
    expect(pickLocaleEntry({ de: locales.de, pl: locales.pl }, 'fr')?.locale).toBe('de')
  })

  it('resolves scope-exactly: tenant context never inherits instance rows', async () => {
    const instanceDoc = Object.assign(new LegalDocument(), {
      id: '11111111-1111-4111-8111-111111111111',
      tenantId: null,
      kind: 'privacy',
      version: 1,
      status: 'published',
      locales: { en: { title: 'Instance Privacy', markdown: 'Instance text' } },
      publishedLocales: { en: { title: 'Instance Privacy', markdown: 'Instance text' } },
      contentHash: 'sha256:abc',
      effectiveAt: new Date('2026-01-01T00:00:00.000Z'),
      publishedAt: new Date('2026-01-01T00:00:00.000Z'),
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    })

    const rows = [instanceDoc]
    const em = {
      fork() {
        return this
      },
      findOne: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
        if (where.effectiveAt && typeof where.effectiveAt === 'object' && '$gt' in where.effectiveAt) {
          return null
        }
        return rows.find((r) => r.tenantId === where.tenantId && r.kind === where.kind && r.status === where.status) ?? null
      }),
    }

    const service = new LegalDocumentService(em as never, null)
    const tenantResult = await service.resolveCurrent('privacy', { tenantId: '22222222-2222-4222-8222-222222222222' }, 'en')
    expect(tenantResult).toBeNull()

    const instanceResult = await service.resolveCurrent('privacy', { tenantId: null }, 'en')
    expect(instanceResult?.id).toBe(instanceDoc.id)
    expect(instanceResult?.title).toBe('Instance Privacy')
  })

  it('bakes identity tokens, computes canonical hash, invalidates cache, and emits event on publish', async () => {
    const draft = Object.assign(new LegalDocument(), {
      id: '33333333-3333-4333-8333-333333333333',
      tenantId: '44444444-4444-4444-8444-444444444444',
      organizationId: null,
      kind: 'terms',
      version: 2,
      status: 'draft',
      locales: {
        en: { title: 'Terms for {{controllerName}}', markdown: 'Contact {{controllerEmail}}' },
      },
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    })

    const cache = createMockCache()
    const em = {
      fork() {
        return this
      },
      findOne: jest.fn(async () => draft),
      flush: jest.fn(async () => undefined),
    }
    const container = {
      resolve: (name: string) => {
        if (name === 'cache') return cache
        if (name === 'legalEntityService') {
          return {
            resolve: async () => ({
              identity: { name: 'Acme Corp', email: 'legal@acme.test' },
              source: 'tenant',
            }),
          }
        }
        throw new Error(`Unexpected resolve: ${name}`)
      },
    }

    const service = new LegalDocumentService(em as never, container)
    const published = await service.publish({
      id: draft.id,
      tenantId: draft.tenantId!,
    })

    expect(published.status).toBe('published')
    expect(published.publishedLocales).toEqual({
      en: { title: 'Terms for Acme Corp', markdown: 'Contact legal@acme.test' },
    })
    expect(published.contentHash).toBe(
      computeLegalDocumentContentHash({
        kind: 'terms',
        version: 2,
        locales: published.publishedLocales!,
      }),
    )
    expect(cache.delete).toHaveBeenCalled()
    expect(emitContentEventMock).toHaveBeenCalledWith(
      'content.legal_document.published',
      expect.objectContaining({
        id: draft.id,
        tenantId: draft.tenantId,
        kind: 'terms',
        version: 2,
        contentHash: published.contentHash,
      }),
      { persistent: true, tenantId: draft.tenantId, organizationId: null },
    )
  })

  it('refuses republishing an already published document with 409', async () => {
    const publishedDoc = Object.assign(new LegalDocument(), {
      id: '33333333-3333-4333-8333-333333333333',
      tenantId: null,
      kind: 'privacy',
      version: 1,
      status: 'published',
      locales: { en: { title: 'Privacy', markdown: 'Body' } },
      updatedAt: new Date(),
    })
    const em = {
      fork() {
        return this
      },
      findOne: jest.fn(async () => publishedDoc),
      flush: jest.fn(),
    }
    const service = new LegalDocumentService(em as never, null)
    await expect(service.publish({ id: publishedDoc.id, tenantId: null })).rejects.toMatchObject({
      status: 409,
    })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('refuses publishing a draft with empty locale content with 422', async () => {
    const emptyDraft = Object.assign(new LegalDocument(), {
      id: '33333333-3333-4333-8333-333333333333',
      tenantId: null,
      kind: 'privacy',
      version: 1,
      status: 'draft',
      locales: { en: { title: 'Title', markdown: '   ' } },
      updatedAt: new Date(),
    })
    const em = {
      fork() {
        return this
      },
      findOne: jest.fn(async () => emptyDraft),
      flush: jest.fn(),
    }
    const service = new LegalDocumentService(em as never, null)
    await expect(service.publish({ id: emptyDraft.id, tenantId: null })).rejects.toMatchObject({
      status: 422,
    })
  })
})

it('resolves multiple current documents with one SQL statement and picks a locale per document', async () => {
  const date = new Date('2026-01-01T00:00:00.000Z')
  const rows = [
    {
      id: 'privacy-id',
      kind: 'privacy',
      version: 3,
      effective_at: date,
      published_at: date,
      content_hash: 'sha256:privacy',
      locales: { en: { title: 'Privacy policy', markdown: 'Privacy' } },
    },
    {
      id: 'terms-id',
      kind: 'terms',
      version: 2,
      effective_at: date,
      published_at: date,
      content_hash: 'sha256:terms',
      locales: { pl: { title: 'Regulamin', markdown: 'Warunki' } },
    },
  ]
  const execute = jest.fn(async () => rows)
  const service = new LegalDocumentService({ execute } as never)
  const tenantId = '11111111-1111-4111-8111-111111111111'

  await expect(service.resolveCurrentBatch(['terms', 'privacy', 'missing', 'Terms'], { tenantId }, 'pl-PL')).resolves.toMatchObject([
    { id: 'terms-id', version: 2, locale: 'pl', title: 'Regulamin' },
    { id: 'privacy-id', version: 3, locale: 'en', title: 'Privacy policy' },
  ])
  expect(execute).toHaveBeenCalledTimes(1)
  expect(execute).toHaveBeenCalledWith(
    expect.stringContaining('order by kind, version desc'),
    [tenantId, 'terms', 'privacy', 'missing', expect.any(Date)],
  )
})

it('reports a cache outage and still resolves published content from the database', async () => {
  const { registerTelemetryRuntime } = await import('@open-mercato/shared/lib/telemetry/runtime')
  const error = new Error('test cache outage')
  const reportError = jest.fn()
  const unregister = registerTelemetryRuntime({ reportError } as never)
  const date = new Date('2026-01-01T00:00:00.000Z')
  const document = Object.assign(new LegalDocument(), {
    id: 'terms-id', kind: 'terms', version: 1, effectiveAt: date,
    locales: { en: { title: 'Terms', markdown: 'Published terms' } },
  })
  const findOne = jest.fn().mockResolvedValueOnce(document).mockResolvedValueOnce(null)
  const cache = { ...createMockCache(), get: jest.fn().mockRejectedValue(error) }
  const container = { resolve: () => cache }
  const service = new LegalDocumentService({ findOne } as never, container as never)

  try {
    await expect(service.resolveCurrent('terms', { tenantId: null })).resolves.toMatchObject({
      id: 'terms-id', title: 'Terms',
    })
    expect(reportError).toHaveBeenCalledWith(error, { code: 'content.legal_documents.document_cache_read_failed' })
    expect(findOne).toHaveBeenCalledTimes(2)
  } finally {
    unregister()
  }
})


it('reports a broken cache registration and skips an absent registration', async () => {
  const error = new Error('test cache resolver outage')
  const reportError = jest.fn(() => { throw new Error('telemetry unavailable') })
  const unregister = registerTelemetryErrorReporter(reportError)
  const resolve = jest.fn(() => { throw error })
  try {
    await expect(invalidateCacheOnPublish({}, { resolve, hasRegistration: () => false })).resolves.toBeUndefined()
    expect(resolve).not.toHaveBeenCalled()
    expect(reportError).not.toHaveBeenCalled()

    await expect(invalidateCacheOnPublish({}, { resolve, hasRegistration: () => true })).resolves.toBeUndefined()
    expect(resolve).toHaveBeenCalledWith('cache')
    expect(reportError).toHaveBeenCalledWith(error, { code: 'content.optional_dependency.resolve_failed' })
  } finally {
    unregister()
  }
})

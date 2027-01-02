jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: async (_tenantId: string | null, fn: () => Promise<unknown>) => fn(),
}), { virtual: true })

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

const TEST_ORG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TEST_TENANT_ID = '123e4567-e89b-12d3-a456-426614174000'

jest.mock('@open-mercato/shared/lib/auth/server', () => {
  const auth = {
    sub: 'u1',
    tenantId: '123e4567-e89b-12d3-a456-426614174000',
    orgId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    roles: ['admin'],
  }
  return {
    getAuthFromRequest: async () => auth,
    getAuthFromCookies: async () => auth,
  }
})

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({
    selectedId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    filterIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    allowedIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    tenantId: '123e4567-e89b-12d3-a456-426614174000',
  }),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/localization/translatable-fields', () => ({
  getTranslatableFields: () => ['title'],
  getTranslatableFieldExpander: () => undefined,
  isSafeTranslationField: (key: string) => key === 'title',
}))

import { asValue, createContainer, InjectionMode } from 'awilix'
import { z } from 'zod'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { registerTranslationOverlayPlugin } from '@open-mercato/shared/lib/localization/overlay-plugin'
import { applyLocalizedContent } from '@open-mercato/shared/lib/localization/resolver'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'

class MockEntity {}

function mockContainer(queryImpl: (entity: string, opts: any) => Promise<any>) {
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  const services = {
    queryEngine: { query: jest.fn(queryImpl) },
    em: {
      getMetadata: () => undefined,
      fork: () => ({}),
    },
    rbacService: {
      userHasAllFeatures: jest.fn(async () => true),
      getGrantedFeatures: jest.fn(async () => ['*']),
    },
    accessLogService: { log: jest.fn(async () => undefined) },
    cache: null,
  }
  container.register({
    queryEngine: asValue(services.queryEngine),
    em: asValue(services.em),
    rbacService: asValue(services.rbacService),
    accessLogService: asValue(services.accessLogService),
    cache: asValue(services.cache),
  })
  ;(createRequestContainer as jest.Mock).mockResolvedValue(container)
  return services
}

const listSchema = z.object({
  page: z.coerce.number().min(1).default(1),
  pageSize: z.coerce.number().min(1).max(100).default(50),
  sortField: z.string().optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
}).passthrough()

describe('CRUD export completeness, localization, and field collisions (CRUD-01, CRUD-02, CRUD-06)', () => {
  afterEach(() => {
    registerTranslationOverlayPlugin(null, null)
  })

  describe('CRUD-01: encrypted sort row cap fails export explicitly while preserving count-only behavior', () => {
    function buildPagedQuery(totalRows: number, options: { sortCap: number | null; countCap: number | null }) {
      const rows = Array.from({ length: totalRows }, (_, i) => ({
        id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
        title: `Row ${i + 1}`,
      }))
      return async (entity: string, opts: any) => {
        const page = opts.page?.page ?? 1
        const pageSize = opts.page?.pageSize ?? 100
        const sortTruncated = options.sortCap !== null && rows.length > options.sortCap
        const pool = sortTruncated ? rows.slice(0, options.sortCap!) : rows
        const items = pool.slice((page - 1) * pageSize, page * pageSize)
        const countTruncated = options.countCap !== null && rows.length > options.countCap
        const total = countTruncated ? options.countCap! : rows.length
        const meta: Record<string, unknown> = {}
        if (sortTruncated) {
          meta.encryptedSortRowCapWarning = {
            entity,
            sortFields: ['title'],
            maxRows: options.sortCap!,
            totalMatched: total,
          }
        }
        if (countTruncated) {
          meta.listCountCapWarning = { entity, cap: options.countCap! }
        }
        return { items, total, page, pageSize, ...(Object.keys(meta).length ? { meta } : {}) }
      }
    }

    it.each(['csv', 'json', 'xml', 'markdown'] as const)(
      'returns HTTP 422 with retry guidance for %s export when encryptedSortRowCapWarning appears (normal and full)',
      async (format) => {
        mockContainer(buildPagedQuery(101, { sortCap: 100, countCap: 100 }))
        const route = makeCrudRoute({
          metadata: { GET: { requireAuth: true } },
          orm: { entity: MockEntity, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId' },
          indexer: { entityType: 'customers:customer_entity' },
          list: {
            schema: listSchema,
            entityId: 'customers:customer_entity',
            fields: ['id', 'title'],
            export: { batchSize: 100 },
          },
        })
        for (const scopeParam of ['', '&exportScope=full']) {
          const res = await route.GET(
            new Request(`https://example.test/api/test?format=${format}${scopeParam}&sortField=title`),
          )
          expect(res.status).toBe(422)
          const body = await res.json()
          expect(body.code).toBe('EXPORT_SORT_ROW_CAP_EXCEEDED')
          expect(body.maxRows).toBe(100)
          expect(body.retry?.suggestedSortField).toBe('id')
        }
      },
    )

    it('preserves complete export for cap-1, exact cap, exact batch multiple, and count-only cap (no sort cap)', async () => {
      for (const [totalRows, sortCap, countCap] of [
        [99, 100, 100],
        [100, 100, 100],
        [200, null, 100],
        [201, null, 100],
      ] as const) {
        mockContainer(buildPagedQuery(totalRows, { sortCap, countCap }))
        const route = makeCrudRoute({
          metadata: { GET: { requireAuth: true } },
          orm: { entity: MockEntity, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId' },
          indexer: { entityType: 'customers:customer_entity' },
          list: {
            schema: listSchema,
            entityId: 'customers:customer_entity',
            fields: ['id', 'title'],
            export: { batchSize: 100 },
          },
        })
        const res = await route.GET(new Request('https://example.test/api/test?format=json'))
        expect(res.status).toBe(200)
        const rows = await res.json()
        expect(rows).toHaveLength(totalRows)
        expect(new Set(rows.map((r: any) => r.Id)).size).toBe(totalRows)
      }
    })
  })

  describe('CRUD-02: translated export applies localization consistently across all batches', () => {
    it.each([99, 100, 101, 201])(
      'resolves locale once and translates all %i rows across batches while leaving untranslated rows intact',
      async (count) => {
        const rows = Array.from({ length: count }, (_, i) => ({
          id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
          title: i === count - 1 ? 'Desk' : 'Desk',
          untranslated: i % 50 === 0,
        }))
        mockContainer(async (_entity, opts) => {
          const page = opts.page?.page ?? 1
          const pageSize = opts.page?.pageSize ?? 100
          return {
            items: rows.slice((page - 1) * pageSize, page * pageSize),
            total: rows.length,
            page,
            pageSize,
          }
        })
        const resolveLocale = jest.fn(() => 'pl')
        const overlayCalls: number[] = []
        registerTranslationOverlayPlugin(
          async (items: any[], { entityType, locale }) => {
            overlayCalls.push(items.length)
            return items.map((item) =>
              item.untranslated
                ? item
                : applyLocalizedContent(item, { pl: { title: 'Biurko' } }, locale, entityType),
            )
          },
          resolveLocale,
        )
        const afterList = jest.fn()
        const route = makeCrudRoute({
          metadata: { GET: { requireAuth: true } },
          orm: { entity: MockEntity, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId' },
          indexer: { entityType: 'catalog:catalog_product' },
          list: {
            schema: listSchema,
            entityId: 'catalog:catalog_product',
            fields: ['id', 'title'],
            export: { batchSize: 100 },
          },
          hooks: { afterList },
        })

        const normalRes = await route.GET(new Request('https://example.test/api/test?format=json'))
        expect(normalRes.status).toBe(200)
        const exported = await normalRes.json()
        expect(exported).toHaveLength(count)
        expect(resolveLocale).toHaveBeenCalledTimes(1)
        expect(afterList).toHaveBeenCalledTimes(1)
        const expectedUntranslated = Math.ceil(count / 50)
        expect(exported.filter((r: any) => r.Title === 'Biurko')).toHaveLength(count - expectedUntranslated)
        expect(exported.at(-1).Title).toBe(count - 1 === Math.floor((count - 1) / 50) * 50 ? 'Desk' : 'Biurko')

        // Full raw export preserves documented raw untranslated behavior
        const fullRes = await route.GET(new Request('https://example.test/api/test?format=json&exportScope=full'))
        expect(fullRes.status).toBe(200)
        const fullExported = await fullRes.json()
        expect(fullExported).toHaveLength(count)
        expect(fullExported.every((r: any) => r.Title === 'Desk')).toBe(true)
      },
    )
  })

  describe('CRUD-06: full and normal exports preserve colliding native and custom fields across batches', () => {
    it('preserves both title and cf_title including sparse columns added on batch 2', async () => {
      const batch1 = Array.from({ length: 100 }, (_, i) => ({
        id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
        title: `Desk ${i + 1}`,
      }))
      const batch2 = [
        {
          id: '00000000-0000-4000-8000-000000000101',
          title: 'Desk 101',
          cf_title: 'Supplier desk 101',
        },
      ]
      const all = [...batch1, ...batch2]
      mockContainer(async (_entity, opts) => {
        const page = opts.page?.page ?? 1
        const pageSize = opts.page?.pageSize ?? 100
        return { items: all.slice((page - 1) * pageSize, page * pageSize), total: all.length, page, pageSize }
      })
      const route = makeCrudRoute({
        metadata: { GET: { requireAuth: true } },
        orm: { entity: MockEntity, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId' },
        indexer: { entityType: 'catalog:catalog_product' },
        list: {
          schema: listSchema,
          entityId: 'catalog:catalog_product',
          fields: ['id', 'title'],
          export: { batchSize: 100 },
        },
      })

      for (const scopeParam of ['', '&exportScope=full']) {
        const jsonRes = await route.GET(new Request(`https://example.test/api/test?format=json${scopeParam}`))
        expect(jsonRes.status).toBe(200)
        const rows = await jsonRes.json()
        expect(rows).toHaveLength(101)
        expect(rows[100]['Title']).toBe('Desk 101')
        expect(rows[100]['Title (cf_title)']).toBe('Supplier desk 101')

        const csvRes = await route.GET(new Request(`https://example.test/api/test?format=csv${scopeParam}`))
        const csvLines = (await csvRes.text()).split('\n')
        expect(csvLines[0]).toContain('Title')
        expect(csvLines[0]).toContain('Title (cf_title)')
        expect(csvLines[101]).toContain('Desk 101')
        expect(csvLines[101]).toContain('Supplier desk 101')
      }
    })
  })
})

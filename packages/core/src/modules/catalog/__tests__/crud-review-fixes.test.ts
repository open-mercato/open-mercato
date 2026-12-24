import fs from 'node:fs'
import path from 'node:path'
import { asValue, createContainer, InjectionMode } from 'awilix'
import { CommandBus, commandRegistry } from '@open-mercato/shared/lib/commands'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import { readPreferredIdOrder } from '@open-mercato/shared/lib/query/types'
import {
  buildProductFilters,
  compareProductSearchRelevance,
  hasExplicitProductSort,
} from '../lib/productFilters'
import { loadClaimLines } from '../../warranty_claims/lib/claimLines'
import {
  classifyDefaultAssigneeCandidates,
  collectProjectMemberships,
  readProjectMembershipPage,
  resolveSelectedDefaultAssignee,
} from '../../staff/lib/time-tracking-ui/projectDefaultAssignee'
import { collectCompleteSalesPages } from '../../sales/components/documents/ReturnsSection'
import { computeAvailableReturnQuantity, sumShippedQuantityByLine } from '../../sales/lib/returnQuantity'
import '../commands/priceKinds'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/likeFilterWarning', () => ({
  warnOnEncryptedLikeFilter: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  buildCustomFieldFiltersFromQuery: jest.fn(async () => ({})),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: jest.fn(),
  apiCall: jest.fn(),
  withScopedApiRequestHeaders: jest.fn((_h, fn) => fn()),
}))

import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'

describe('CRUD 1.0 review fixes — core coverage (CRUD-05, CRUD-09, CRUD-10, CRUD-12)', () => {
  afterEach(() => {
    jest.clearAllMocks()
  })

  describe('CRUD-05: exact SKU ranking before pagination and both sort parameter pairs', () => {
    it.each([8, 10, 100])(
      'ranks exact SKU ahead of %i prefix matches ordered earlier by ID, without duplicates across pages',
      async (prefixCount) => {
        const prefixRows = Array.from({ length: prefixCount }, (_, idx) => ({
          id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
          sku: `D01-${String(idx + 1).padStart(3, '0')}`,
          title: `Desk ${String(idx + 1).padStart(3, '0')}`,
        }))
        const exactRow = {
          id: `00000000-0000-4000-8000-${String(prefixCount + 999).padStart(12, '0')}`,
          sku: 'D01',
          title: 'Zebra Desk',
        }
        ;(findWithDecryption as jest.Mock).mockResolvedValueOnce([...prefixRows, exactRow])

        const ctx: any = {
          auth: { tenantId: 'tenant-1', orgId: 'org-1' },
          selectedOrganizationId: 'org-1',
          organizationIds: ['org-1'],
          container: {
            resolve: () => ({ fork: () => ({}) }),
          },
        }
        const filters = await buildProductFilters(
          { page: 1, pageSize: 8, search: 'D01' } as any,
          ctx,
        )
        const orderedIds = readPreferredIdOrder(filters)
        expect(orderedIds).toBeDefined()
        expect(orderedIds).toHaveLength(prefixCount + 1)
        expect(orderedIds![0]).toBe(exactRow.id)
        expect(new Set(orderedIds).size).toBe(prefixCount + 1)

        // Slicing into pages of 8 yields exact SKU on page 1 and zero duplicates/missing IDs
        const pages: string[][] = []
        for (let offset = 0; offset < orderedIds!.length; offset += 8) {
          pages.push(orderedIds!.slice(offset, offset + 8))
        }
        expect(pages[0]).toContain(exactRow.id)
        expect(pages.flat()).toEqual(orderedIds)
      },
    )

    it('respects both sortField/sortDir and sort/order explicit sort pairs', async () => {
      expect(hasExplicitProductSort({ search: 'D01' })).toBe(false)
      expect(hasExplicitProductSort({ search: 'D01', sortField: 'title', sortDir: 'asc' })).toBe(true)
      expect(hasExplicitProductSort({ search: 'D01', sort: 'title', order: 'asc' })).toBe(true)

      const candidates = [
        { id: '00000000-0000-4000-8000-000000000001', sku: 'D01-1', title: 'Alpha' },
        { id: '00000000-0000-4000-8000-000000000002', sku: 'D01', title: 'Beta' },
      ]
      for (const explicitQuery of [
        { page: 1, pageSize: 8, search: 'D01', sortField: 'title', sortDir: 'asc' },
        { page: 1, pageSize: 8, search: 'D01', sort: 'title', order: 'asc' },
      ]) {
        ;(findWithDecryption as jest.Mock).mockResolvedValueOnce(candidates)
        const ctx: any = {
          auth: { tenantId: 'tenant-1', orgId: 'org-1' },
          selectedOrganizationId: 'org-1',
          organizationIds: ['org-1'],
          container: { resolve: () => ({ fork: () => ({}) }) },
        }
        const filters = await buildProductFilters(explicitQuery as any, ctx)
        expect(readPreferredIdOrder(filters)).toBeUndefined()
      }
    })

    it('breaks relevance ties deterministically by title then ID', () => {
      const items = [
        { id: 'id-b', sku: 'D01-1', title: 'Same' },
        { id: 'id-a', sku: 'D01-2', title: 'Same' },
        { id: 'id-c', sku: 'D01', title: 'Later' },
      ]
      const sorted = [...items].sort((a, b) => compareProductSearchRelevance('d01', a, b))
      expect(sorted.map((x) => x.id)).toEqual(['id-c', 'id-a', 'id-b'])
    })
  })

  describe('CRUD-09 & CRUD-12: capped pagination readers and 101-shipment return availability', () => {
    it('loadClaimLines loads all 101 lines when totalIsCapped is true at cap 100', async () => {
      const allLines = Array.from({ length: 101 }, (_, i) => ({ id: `line-${i + 1}`, lineNo: i + 1 }))
      ;(readApiResultOrThrow as jest.Mock).mockImplementation(async (url: string) => {
        const page = Number(new URL(url, 'https://fixture.invalid').searchParams.get('page'))
        return {
          items: allLines.slice((page - 1) * 100, page * 100),
          pageSize: 100,
          total: 100,
          totalPages: 1,
          totalIsCapped: true,
        }
      })

      const res = await loadClaimLines('claim-1', 'load failed')
      expect(res.items).toHaveLength(101)
      expect(res.truncated).toBeFalsy()
    })

    it('collectProjectMemberships loads member 101 under cap=100 so selected assignee stays usable', async () => {
      const rows = Array.from({ length: 101 }, (_, i) => ({
        id: `m-${i + 1}`,
        staffMemberId: `member-${i + 1}`,
        status: 'active',
      }))
      const collected = await collectProjectMemberships(async (page) =>
        readProjectMembershipPage({
          ok: true,
          result: {
            items: rows.slice((page - 1) * 100, page * 100),
            pageSize: 100,
            totalPages: 1,
            totalIsCapped: true,
          },
        }),
      )
      expect(collected.rows).toHaveLength(101)
      expect(collected.truncated).toBe(false)
      const candidates = classifyDefaultAssigneeCandidates(collected.rows, 0, new Date('2026-12-12'))
      const selected = resolveSelectedDefaultAssignee(candidates, 'member-101', collected.truncated)
      expect(selected.unusable).toBe(false)
      expect(selected.candidate?.staffMemberId).toBe('member-101')
    })

    it('collectCompleteSalesPages loads shipment 101 across server-clamped 100-row pages and rejects page-2 failure', async () => {
      const lineA = 'aaaaaaaa-bbbb-4ccc-8ddd-ffffffffffff'
      const lineB = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
      const shipments = Array.from({ length: 101 }, (_, idx) => ({
        items: [{ orderLineId: idx === 100 ? lineB : lineA, quantity: 1 }],
      }))

      const fetchOk = async (url: string) => {
        const parsed = new URL(url, 'https://fixture.invalid')
        const page = Number(parsed.searchParams.get('page'))
        const effectiveSize = Math.min(Number(parsed.searchParams.get('pageSize') || 100), 100)
        return {
          ok: true,
          result: {
            items: shipments.slice((page - 1) * effectiveSize, page * effectiveSize),
            pageSize: effectiveSize,
            totalPages: Math.ceil(shipments.length / effectiveSize),
            totalIsCapped: false,
          },
        }
      }

      const collectedShipments = await collectCompleteSalesPages(
        fetchOk,
        '/api/sales/shipments',
        'order-1',
        'Failed to load returns.',
      )
      expect(collectedShipments).toHaveLength(101)
      const shippedByLine = sumShippedQuantityByLine(collectedShipments)
      expect(computeAvailableReturnQuantity({ quantity: 1, returnedQuantity: 0, shippedQuantity: shippedByLine.get(lineB) ?? 0 })).toBe(1)

      // Unreadable second page MUST reject instead of computing availability from page 1 alone
      const fetchFailPage2 = async (url: string) => {
        const page = Number(new URL(url, 'https://fixture.invalid').searchParams.get('page'))
        if (page === 2) return { ok: false, result: null }
        return fetchOk(url)
      }
      await expect(
        collectCompleteSalesPages(fetchFailPage2, '/api/sales/shipments', 'order-1', 'Failed to load returns.'),
      ).rejects.toThrow('Failed to load returns.')
    })
  })

  describe('CRUD-10: every indexer-backed CRUD command marks entity changes without missing dispatches', () => {
    it('priceKinds create/update/delete + undo/redo emit exactly one indexer change per mutation', async () => {
      const createHandler = commandRegistry.get('catalog.priceKinds.create')
      const updateHandler = commandRegistry.get('catalog.priceKinds.update')
      const deleteHandler = commandRegistry.get('catalog.priceKinds.delete')
      expect(createHandler?.atomicReplay).toBe(true)
      expect(updateHandler?.atomicReplay).toBe(true)
      expect(deleteHandler?.atomicReplay).toBe(true)

      const records: any[] = []
      const emitted: Array<{ action: string; entityType?: string; id: string }> = []
      const em: any = {
        fork() {
          return em
        },
        isInTransaction: () => false,
        begin: jest.fn(async () => undefined),
        commit: jest.fn(async () => undefined),
        rollback: jest.fn(async () => undefined),
        findOne: jest.fn(async (_Model: any, where: Record<string, unknown>) =>
          records.find((r) =>
            Object.entries(where).every(([k, v]) => (v === null ? r[k] == null : r[k] === v)),
          ) ?? null,
        ),
        count: jest.fn(async () => 0),
        create: jest.fn((Model: any, data: Record<string, unknown>) =>
          Object.assign(new Model(), { id: data.id ?? '11111111-1111-4111-8111-111111111111' }, data),
        ),
        persist: jest.fn((row: any) => {
          records.push(row)
        }),
        remove: jest.fn((row: any) => {
          const idx = records.indexOf(row)
          if (idx >= 0) records.splice(idx, 1)
        }),
        flush: jest.fn(async () => undefined),
      }
      const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
      const dataEngine = new DefaultDataEngine(em, container)
      dataEngine.emitOrmEntityEvent = jest.fn(async (opts: any) => {
        emitted.push({ action: opts.action, entityType: opts.indexer?.entityType, id: opts.identifiers.id })
      })
      const logs: any[] = []
      const actionLogService = {
        log: jest.fn(async (payload: any) => {
          const row = { id: `log-${logs.length + 1}`, executionState: 'done', ...payload }
          logs.push(row)
          return row
        }),
        findByUndoToken: jest.fn(async (token: string) => logs.find((l) => l.undoToken === token) ?? null),
        claimForUndo: jest.fn(async () => true),
        markUndone: jest.fn(async () => undefined),
        claimForRedo: jest.fn(async () => true),
        releaseRedoClaim: jest.fn(async () => true),
      }
      container.register({
        em: asValue(em),
        dataEngine: asValue(dataEngine),
        actionLogService: asValue(actionLogService),
        rbacService: asValue({
          resolveFeatureOrganizationAccess: async () => ({ unrestricted: true, filterOrganizationIds: () => [] }),
        }),
      })
      const tenantId = '22222222-2222-4222-8222-222222222222'
      const ctx: any = {
        container,
        auth: { sub: '33333333-3333-4333-8333-333333333333', tenantId, orgId: null },
        organizationScope: null,
        selectedOrganizationId: null,
        organizationIds: null,
      }
      const bus = new CommandBus()

      // Create
      const created = await bus.execute('catalog.priceKinds.create', {
        ctx,
        input: { tenantId, code: 'retail', title: 'Retail' },
      })
      expect(emitted).toEqual([
        { action: 'created', entityType: 'catalog:catalog_price_kind', id: (created.result as any).priceKindId },
      ])

      // Rename (update)
      emitted.length = 0
      await bus.execute('catalog.priceKinds.update', {
        ctx,
        input: { id: (created.result as any).priceKindId, title: 'Retail Renamed' },
      })
      expect(emitted).toEqual([
        { action: 'updated', entityType: 'catalog:catalog_price_kind', id: (created.result as any).priceKindId },
      ])

      // Delete
      emitted.length = 0
      const deleted = await bus.execute('catalog.priceKinds.delete', {
        ctx,
        input: { id: (created.result as any).priceKindId },
      })
      expect(emitted).toEqual([
        { action: 'deleted', entityType: 'catalog:catalog_price_kind', id: (created.result as any).priceKindId },
      ])

      // Undo delete
      emitted.length = 0
      await bus.undo(deleted.logEntry.undoToken, ctx)
      expect(emitted).toEqual([
        { action: 'created', entityType: 'catalog:catalog_price_kind', id: (created.result as any).priceKindId },
      ])

      // Undo create + Redo create
      emitted.length = 0
      await bus.undo(created.logEntry.undoToken, ctx)
      expect(emitted).toEqual([
        { action: 'deleted', entityType: 'catalog:catalog_price_kind', id: (created.result as any).priceKindId },
      ])

      emitted.length = 0
      await bus.execute('catalog.priceKinds.create', {
        ctx,
        input: { tenantId, code: 'retail', title: 'Retail' },
        redoLogEntry: created.logEntry,
      })
      expect(emitted).toEqual([
        { action: 'created', entityType: 'catalog:catalog_price_kind', id: (created.result as any).priceKindId },
      ])
    })

    it('every makeCrudRoute declaring indexer backed by commands emits entity change marks', () => {
      const repoRoot = path.resolve(__dirname, '../../../../../..')
      const packagesDir = path.join(repoRoot, 'packages')
      const walk = (dir: string, out: string[] = []): string[] => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (['node_modules', 'dist', '__tests__', '__integration__'].includes(entry.name)) continue
          const full = path.join(dir, entry.name)
          if (entry.isDirectory()) walk(full, out)
          else if (full.endsWith('.ts')) out.push(full)
        }
        return out
      }
      const allFiles = walk(packagesDir)
      const routeFiles = allFiles.filter((f) => f.includes(`${path.sep}api${path.sep}`) && f.endsWith('route.ts'))
      const cmdFiles = allFiles.filter((f) => f.includes(`${path.sep}commands${path.sep}`))
      const cmdMap = new Map<string, { file: string; hasMark: boolean }>()
      for (const cf of cmdFiles) {
        const txt = fs.readFileSync(cf, 'utf8')
        const re = /id:\s*['"]([a-zA-Z0-9_.-]+)['"]/g
        let m: RegExpExecArray | null
        while ((m = re.exec(txt))) {
          const hasMark =
            /markOrmEntityChange|emitCrudSideEffects|runCrudCommandWrite|emitCatalogQueryIndexEvent|dataEngine\.(create|update|delete)OrmEntity/.test(
              txt,
            )
          cmdMap.set(m[1], { file: cf, hasMark })
        }
      }
      const missing: Array<{ route: string; commandId: string; cmdFile: string }> = []
      for (const rf of routeFiles) {
        const txt = fs.readFileSync(rf, 'utf8')
        if (!/makeCrudRoute\s*\(/.test(txt) || !/\bindexer\s*:/.test(txt)) continue
        const re = /commandId:\s*['"]([a-zA-Z0-9_.-]+)['"]/g
        let m: RegExpExecArray | null
        while ((m = re.exec(txt))) {
          const info = cmdMap.get(m[1])
          if (info && !info.hasMark) {
            missing.push({
              route: path.relative(repoRoot, rf),
              commandId: m[1],
              cmdFile: path.relative(repoRoot, info.file),
            })
          }
        }
      }
      expect(missing).toEqual([])
    })
  })
})

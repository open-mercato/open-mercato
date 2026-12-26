import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import * as telemetryRuntime from '@open-mercato/shared/lib/telemetry/runtime'
import * as insertModule from '../insert'
import * as linksModule from '../links'
import { runPerfSeed, SEED_PERF_EXIT, type PerfSeedDeps } from '../run'
import * as setupModule from '../setup'
import * as verifyModule from '../verify'
import { emptyManifestCounts } from '../types'
import { makeTestContext, TEST_ANCHOR, TEST_SCOPE } from './fixtures'

const ORIGINAL_ENCRYPTION = process.env.TENANT_DATA_ENCRYPTION

afterEach(() => {
  jest.restoreAllMocks()
  if (ORIGINAL_ENCRYPTION === undefined) delete process.env.TENANT_DATA_ENCRYPTION
  else process.env.TENANT_DATA_ENCRYPTION = ORIGINAL_ENCRYPTION
})

function makeMockContainer() {
  const dispose = jest.fn().mockResolvedValue(undefined)
  const db = {
    transaction: () => ({
      execute: async (fn: (trx: unknown) => Promise<unknown>) => fn({}),
    }),
  }
  const em = {
    fork: () => em,
    getKysely: () => db,
    transactional: async <T>(fn: (tem: unknown) => Promise<T>) => fn(em),
  }
  const container = {
    resolve: jest.fn((name: string) => (name === 'em' ? em : null)),
    hasRegistration: jest.fn().mockReturnValue(false),
    dispose,
  } as unknown as AppContainer
  return { container, dispose, em, db }
}

describe('sales perfSeed runPerfSeed', () => {
  it('returns exit code 2 on invalid arguments or invalid calendar anchor', async () => {
    const errors: string[] = []
    const deps: PerfSeedDeps = {
      createContainer: jest.fn(),
      writeLine: jest.fn(),
      writeError: (line) => errors.push(line),
    }
    expect(await runPerfSeed(['--tier', 'XS'], deps)).toBe(SEED_PERF_EXIT.usage)
    expect(deps.createContainer).not.toHaveBeenCalled()

    expect(
      await runPerfSeed(
        ['--tenant', TEST_SCOPE.tenantId, '--org', TEST_SCOPE.organizationId, '--tier', 'XS', '--anchor', '2026-02-30'],
        deps,
      ),
    ).toBe(SEED_PERF_EXIT.usage)
    expect(errors.some((line) => /invalid (calendar )?date/i.test(line))).toBe(true)
  })

  it('completes --dry-run without touching the database', async () => {
    const lines: string[] = []
    const createContainer = jest.fn()
    const exit = await runPerfSeed(
      [
        '--tenant', TEST_SCOPE.tenantId,
        '--org', TEST_SCOPE.organizationId,
        '--tier', 'XS',
        '--scale', '0.04',
        '--anchor', TEST_ANCHOR,
        '--dry-run',
      ],
      {
        createContainer,
        writeLine: (line) => lines.push(line),
        writeError: jest.fn(),
      },
    )
    expect(exit).toBe(SEED_PERF_EXIT.ok)
    expect(createContainer).not.toHaveBeenCalled()
    expect(lines.some((line) => line.includes('dry run: profile=perf-v1 tier=XS'))).toBe(true)
    expect(lines.some((line) => line.includes('orders: 20'))).toBe(true)
    expect(lines.some((line) => line.includes('quotes: 8'))).toBe(true)
  })

  it('reports identical --dry-run counts (including tagAssignments) as a live run without --owners-file', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    const dryRunLines: string[] = []
    const dryExit = await runPerfSeed(
      [
        '--tenant', TEST_SCOPE.tenantId,
        '--org', TEST_SCOPE.organizationId,
        '--tier', 'XS',
        '--scale', '0.1',
        '--anchor', TEST_ANCHOR,
        '--dry-run',
      ],
      {
        createContainer: jest.fn(),
        writeLine: (line) => dryRunLines.push(line),
        writeError: jest.fn(),
      },
    )
    expect(dryExit).toBe(SEED_PERF_EXIT.ok)
    const dryCounts: Record<string, number> = {}
    for (const line of dryRunLines) {
      const match = /^\[sales:seed-perf\]\s{3}([a-zA-Z]+): (\d+)$/.exec(line)
      if (match) dryCounts[match[1]] = Number(match[2])
    }

    const dir = await mkdtemp(path.join(os.tmpdir(), 'sales-perf-dry-parity-'))
    try {
      const { container } = makeMockContainer()
      const ctx = makeTestContext({ tier: 'XS', scale: 0.1, owners: [] })
      jest.spyOn(setupModule, 'validatePerfSeedScope').mockResolvedValue(null)
      jest.spyOn(setupModule, 'ensurePerfSetup').mockResolvedValue({ refs: ctx.refs, sequenceIdsToCreate: [] })
      jest.spyOn(setupModule, 'ensureBackingDocumentSequences').mockResolvedValue(undefined)
      jest.spyOn(insertModule, 'withPerfSeedLock').mockImplementation(async (_db, _scope, _outDir, fn) => fn())
      jest.spyOn(insertModule, 'loadTableSchema').mockResolvedValue({ columns: new Map(), jsonbColumns: new Map(), softDeleteTables: new Set() })
      jest.spyOn(insertModule, 'insertRows').mockImplementation(async (_db, _table, rows) => rows.length)
      jest.spyOn(verifyModule, 'captureTableCounts').mockResolvedValue(emptyManifestCounts())
      jest.spyOn(verifyModule, 'verifySeed').mockResolvedValue({ ok: true, failures: [], checked: { counts: 25, rows: 100 } })

      const liveExit = await runPerfSeed(
        [
          '--tenant', TEST_SCOPE.tenantId,
          '--org', TEST_SCOPE.organizationId,
          '--tier', 'XS',
          '--scale', '0.1',
          '--anchor', TEST_ANCHOR,
          '--out-dir', dir,
        ],
        {
          createContainer: async () => container,
          writeLine: jest.fn(),
          writeError: jest.fn(),
        },
      )
      expect(liveExit).toBe(SEED_PERF_EXIT.ok)
      const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'))
      expect(dryCounts).toEqual(manifest.counts)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses invalid tenant/org scope and always disposes the container', async () => {
    const { container, dispose } = makeMockContainer()
    jest.spyOn(setupModule, 'validatePerfSeedScope').mockResolvedValue('The organization must be active and belong to the selected tenant.')

    const errors: string[] = []
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sales-perf-scope-'))
    try {
      const exit = await runPerfSeed(
        [
          '--tenant', TEST_SCOPE.tenantId,
          '--org', TEST_SCOPE.organizationId,
          '--tier', 'XS',
          '--out-dir', dir,
        ],
        {
          createContainer: async () => container,
          writeLine: jest.fn(),
          writeError: (line) => errors.push(line),
        },
      )
      expect(exit).toBe(SEED_PERF_EXIT.usage)
      expect(dispose).toHaveBeenCalledTimes(1)
      expect(errors.some((line) => line.includes('organization must be active'))).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses non-empty scopes without --allow-non-empty and returns exit 4 when lock is held', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sales-perf-nonempty-'))
    try {
      const { container } = makeMockContainer()
      jest.spyOn(setupModule, 'validatePerfSeedScope').mockResolvedValue(null)
      jest.spyOn(insertModule, 'withPerfSeedLock').mockResolvedValueOnce(null)
      const lockExit = await runPerfSeed(
        ['--tenant', TEST_SCOPE.tenantId, '--org', TEST_SCOPE.organizationId, '--tier', 'XS', '--out-dir', dir],
        { createContainer: async () => container, writeLine: jest.fn(), writeError: jest.fn() },
      )
      expect(lockExit).toBe(SEED_PERF_EXIT.resumable)

      jest.spyOn(insertModule, 'withPerfSeedLock').mockImplementation(async (_db, _scope, _outDir, fn) => fn())
      jest.spyOn(verifyModule, 'captureTableCounts').mockResolvedValue({ ...emptyManifestCounts(), orders: 3 })
      const errors: string[] = []
      const nonEmptyExit = await runPerfSeed(
        ['--tenant', TEST_SCOPE.tenantId, '--org', TEST_SCOPE.organizationId, '--tier', 'XS', '--out-dir', dir],
        { createContainer: async () => container, writeLine: jest.fn(), writeError: (line) => errors.push(line) },
      )
      expect(nonEmptyExit).toBe(SEED_PERF_EXIT.usage)
      expect(errors.some((line) => line.includes('--allow-non-empty'))).toBe(true)

      // Fresh run with --allow-non-empty and a different seed must fail cleanly when SO-PERF-0000001 already exists
      jest.spyOn(insertModule, 'selectRowsByIds').mockResolvedValue([])
      jest.spyOn(insertModule, 'countByColumnValues').mockImplementation(async (_db, table) => (table === 'sales_orders' ? 1 : 0))
      const collisionErrors: string[] = []
      const collisionExit = await runPerfSeed(
        [
          '--tenant', TEST_SCOPE.tenantId,
          '--org', TEST_SCOPE.organizationId,
          '--tier', 'XS',
          '--seed', '99',
          '--allow-non-empty',
          '--out-dir', dir,
        ],
        { createContainer: async () => container, writeLine: jest.fn(), writeError: (line) => collisionErrors.push(line) },
      )
      expect(collisionExit).toBe(SEED_PERF_EXIT.usage)
      expect(collisionErrors.some((line) => line.includes('SO-PERF-0000001'))).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('writes checkpoint, manifest, catalog, supports --resume after interruption, and propagates verify failures', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sales-perf-run-'))
    try {
      const { container, dispose } = makeMockContainer()
      const ctx = makeTestContext({ orderCount: 10, quoteCount: 4 })
      jest.spyOn(setupModule, 'validatePerfSeedScope').mockResolvedValue(null)
      jest.spyOn(setupModule, 'ensurePerfSetup').mockResolvedValue({ refs: ctx.refs, sequenceIdsToCreate: [] })
      jest.spyOn(setupModule, 'ensureBackingDocumentSequences').mockResolvedValue(undefined)
      jest.spyOn(insertModule, 'withPerfSeedLock').mockImplementation(async (_db, _scope, _outDir, fn) => fn())
      jest.spyOn(insertModule, 'loadTableSchema').mockResolvedValue({ columns: new Map(), jsonbColumns: new Map(), softDeleteTables: new Set() })
      jest.spyOn(verifyModule, 'captureTableCounts').mockResolvedValue(emptyManifestCounts())

      // Fail on the second order batch to exercise interruption + --resume
      let orderCalls = 0
      jest.spyOn(insertModule, 'insertRows').mockImplementation(async (_db, table, rows) => {
        if (table === 'sales_orders') {
          orderCalls += 1
          if (orderCalls === 2) throw new Error('simulated connection reset')
        }
        return rows.length
      })

      const baseArgv = [
        '--tenant', TEST_SCOPE.tenantId,
        '--org', TEST_SCOPE.organizationId,
        '--tier', 'XS',
        '--scale', '0.02',
        '--batch', '5',
        '--anchor', TEST_ANCHOR,
        '--out-dir', dir,
      ]

      const firstExit = await runPerfSeed(baseArgv, {
        createContainer: async () => container,
        writeLine: jest.fn(),
        writeError: jest.fn(),
      })
      expect(firstExit).toBe(SEED_PERF_EXIT.resumable)
      expect(dispose).toHaveBeenCalledTimes(1)

      // Resume without explicit --anchor should reuse saved anchor and finish cleanly
      jest.spyOn(verifyModule, 'verifySeed').mockResolvedValueOnce({
        ok: true,
        failures: [],
        checked: { counts: 25, rows: 40 },
      })
      const resumeArgv = [
        '--tenant', TEST_SCOPE.tenantId,
        '--org', TEST_SCOPE.organizationId,
        '--tier', 'XS',
        '--scale', '0.02',
        '--batch', '5',
        '--resume',
        '--out-dir', dir,
      ]
      const resumeExit = await runPerfSeed(resumeArgv, {
        createContainer: async () => container,
        writeLine: jest.fn(),
        writeError: jest.fn(),
      })
      expect(resumeExit).toBe(SEED_PERF_EXIT.ok)

      const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'))
      const catalog = JSON.parse(await readFile(path.join(dir, 'catalog.json'), 'utf8'))
      expect(manifest.suite).toBe('sales')
      expect(manifest.anchor).toBe(TEST_ANCHOR)
      expect(manifest.counts.orders).toBe(10)
      expect(manifest.counts.quotes).toBe(4)
      expect(catalog.suite).toBe('sales')
      expect(catalog.searchTerms.unique[0].term).toBe('SO-PERF-0000001')

      // Verification failure returns exit code 3
      jest.spyOn(verifyModule, 'verifySeed').mockResolvedValueOnce({
        ok: false,
        failures: ['count orders: expected 10, found 9'],
        checked: { counts: 25, rows: 40 },
      })
      const failVerifyExit = await runPerfSeed(resumeArgv, {
        createContainer: async () => container,
        writeLine: jest.fn(),
        writeError: jest.fn(),
      })
      expect(failVerifyExit).toBe(SEED_PERF_EXIT.verifyFailed)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('classifies --link-existing usage vs infrastructure errors and enforces linked pool drift on --resume', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sales-perf-link-run-'))
    try {
      const { container } = makeMockContainer()
      const ctx = makeTestContext({ orderCount: 5, quoteCount: 2 })
      jest.spyOn(setupModule, 'validatePerfSeedScope').mockResolvedValue(null)
      jest.spyOn(setupModule, 'ensurePerfSetup').mockResolvedValue({ refs: ctx.refs, sequenceIdsToCreate: [] })
      jest.spyOn(setupModule, 'ensureBackingDocumentSequences').mockResolvedValue(undefined)
      jest.spyOn(insertModule, 'withPerfSeedLock').mockImplementation(async (_db, _scope, _outDir, fn) => fn())
      jest.spyOn(insertModule, 'loadTableSchema').mockResolvedValue({ columns: new Map(), jsonbColumns: new Map(), softDeleteTables: new Set() })
      jest.spyOn(insertModule, 'insertRows').mockImplementation(async (_db, _table, rows) => rows.length)
      jest.spyOn(verifyModule, 'captureTableCounts').mockResolvedValue(emptyManifestCounts())
      jest.spyOn(verifyModule, 'verifySeed').mockResolvedValue({ ok: true, failures: [], checked: { counts: 25, rows: 10 } })
      const reportSpy = jest.spyOn(telemetryRuntime, 'reportTelemetryError').mockImplementation(() => undefined)

      // 1. Usage error (empty pool) -> exit code 2, single prefix, no telemetry noise
      jest.spyOn(linksModule, 'loadSalesLinkedPools').mockRejectedValueOnce(
        new linksModule.SalesPerfLinkUsageError('--link-existing requires at least one active customer'),
      )
      const usageErrors: string[] = []
      const usageExit = await runPerfSeed(
        ['--tenant', TEST_SCOPE.tenantId, '--org', TEST_SCOPE.organizationId, '--tier', 'XS', '--scale', '0.01', '--link-existing', '--out-dir', dir],
        { createContainer: async () => container, writeLine: jest.fn(), writeError: (line) => usageErrors.push(line) },
      )
      expect(usageExit).toBe(SEED_PERF_EXIT.usage)
      expect(usageErrors).toEqual(['[sales:seed-perf] --link-existing requires at least one active customer'])
      expect(reportSpy).not.toHaveBeenCalled()

      // 2. Infrastructure / DB outage -> exit code 4 and telemetry reported
      jest.spyOn(linksModule, 'loadSalesLinkedPools').mockRejectedValueOnce(new Error('connection terminated unexpectedly'))
      const infraExit = await runPerfSeed(
        ['--tenant', TEST_SCOPE.tenantId, '--org', TEST_SCOPE.organizationId, '--tier', 'XS', '--scale', '0.01', '--link-existing', '--out-dir', dir],
        { createContainer: async () => container, writeLine: jest.fn(), writeError: jest.fn() },
      )
      expect(infraExit).toBe(SEED_PERF_EXIT.resumable)
      expect(reportSpy).toHaveBeenCalledWith(expect.any(Error), { module: 'sales', code: 'sales.perf_seed_setup_failed' })

      // 3. Successful --link-existing writes sanitized manifest.linkedReferences and detects drift on --resume
      const customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      const productId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
      const variantId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
      const makePools = (fingerprint: string) => ({
        customers: {
          key: 'customers',
          source: 'catalog' as const,
          table: 'customer_entities',
          catalogPath: '/tmp/local-customers-catalog.json',
          ids: [customerId],
          rows: [{
            id: customerId,
            contactId: null,
            kind: 'company' as const,
            displayName: 'Northwind',
            companyName: 'Northwind',
            firstName: '',
            lastName: '',
            primaryEmail: 'sales@northwind.example',
            primaryPhone: '',
            billingAddress: { name: 'Northwind', companyName: 'Northwind', addressLine1: '1 Main', addressLine2: null, city: 'Austin', region: 'TX', postalCode: '78701', country: 'US', latitude: null, longitude: null },
            shippingAddress: { name: 'Northwind', companyName: 'Northwind', addressLine1: '1 Main', addressLine2: null, city: 'Austin', region: 'TX', postalCode: '78701', country: 'US', latitude: null, longitude: null },
          }],
          count: 1,
          fingerprint,
        },
        products: {
          key: 'catalogProducts',
          source: 'database' as const,
          table: 'catalog_product_variants',
          ids: [variantId],
          rows: [{
            productId,
            variantId,
            sku: 'SKU-1',
            name: 'Widget',
            description: 'Widget desc',
            unitPriceMinor: 5_000,
            pricesByCurrency: { USD: 5_000, EUR: 4_500 },
            quantityUnit: 'pcs',
          }],
          count: 1,
          fingerprint: '2'.repeat(64),
        },
      })
      jest.spyOn(linksModule, 'loadSalesLinkedPools').mockResolvedValueOnce(makePools('1'.repeat(64)))
      const linkedExit = await runPerfSeed(
        ['--tenant', TEST_SCOPE.tenantId, '--org', TEST_SCOPE.organizationId, '--tier', 'XS', '--scale', '0.01', '--anchor', TEST_ANCHOR, '--link-existing', '--out-dir', dir],
        { createContainer: async () => container, writeLine: jest.fn(), writeError: jest.fn() },
      )
      expect(linkedExit).toBe(SEED_PERF_EXIT.ok)
      const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'))
      expect(manifest.linkedReferences.customers.catalogPath).toBeUndefined()
      expect(manifest.linkedReferences.customers.count).toBe(1)

      jest.spyOn(linksModule, 'loadSalesLinkedPools').mockResolvedValueOnce(makePools('9'.repeat(64)))
      const driftExit = await runPerfSeed(
        ['--tenant', TEST_SCOPE.tenantId, '--org', TEST_SCOPE.organizationId, '--tier', 'XS', '--scale', '0.01', '--link-existing', '--resume', '--out-dir', dir],
        { createContainer: async () => container, writeLine: jest.fn(), writeError: jest.fn() },
      )
      expect(driftExit).toBe(SEED_PERF_EXIT.usage)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

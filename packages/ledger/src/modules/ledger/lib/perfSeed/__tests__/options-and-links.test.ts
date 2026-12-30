/** @jest-environment node */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  computeInputsChecksum,
  linkedPoolsFingerprint,
  summarizeLinkedPools,
  type PerfSeedDb,
  type SeedScope,
} from '@open-mercato/shared/lib/perfSeed'
import { loadLedgerLinkedRefs } from '../links'
import { LEDGER_SEED_PERF_USAGE, parseLedgerSeedPerfOptions } from '../options'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG_ID = '99999999-9999-4999-8999-999999999999'
const INVOICE_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const INVOICE_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const ORDER_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
const CUSTOMER_1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
const LINE_1 = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1'

function createMockDb(handlers: {
  schemaRows?: Array<{ table_name: string; column_name: string; data_type: string }>
  invoices?: Array<Record<string, unknown>>
  orders?: Array<Record<string, unknown>>
  invoiceLines?: Array<Record<string, unknown>>
}): PerfSeedDb {
  const defaultSchemaRows = handlers.schemaRows ?? [
    { table_name: 'sales_invoices', column_name: 'id', data_type: 'uuid' },
    { table_name: 'sales_invoices', column_name: 'deleted_at', data_type: 'timestamp with time zone' },
    { table_name: 'sales_orders', column_name: 'id', data_type: 'uuid' },
    { table_name: 'sales_orders', column_name: 'deleted_at', data_type: 'timestamp with time zone' },
    { table_name: 'sales_invoice_lines', column_name: 'id', data_type: 'uuid' },
  ]
  const db = {
    getExecutor: () => ({
      transformQuery: (node: unknown) => node,
      compileQuery: (node: unknown) => ({ sql: '', parameters: [], query: node }),
      executeQuery: async (compiled: { query?: unknown }) => {
        const text = JSON.stringify(compiled.query ?? '')
        if (text.includes('information_schema.columns')) {
          return { rows: defaultSchemaRows }
        }
        if (text.includes('sales_invoice_lines')) {
          return { rows: handlers.invoiceLines ?? [] }
        }
        if (text.includes('sales_invoices')) {
          return { rows: handlers.invoices ?? [] }
        }
        if (text.includes('sales_orders')) {
          return { rows: handlers.orders ?? [] }
        }
        return { rows: [] }
      },
      provideConnection: async <T,>(fn: (conn: unknown) => Promise<T>) => fn({}),
    }),
  }
  return db as unknown as PerfSeedDb
}

describe('ledger perfSeed options & --link-existing', () => {
  it('parses valid CLI flags including --link-existing and --sales-catalog', () => {
    const parsed = parseLedgerSeedPerfOptions(
      [
        '--tenant', TENANT_ID,
        '--org', ORG_ID,
        '--tier', 'XS',
        '--scale', '0.1',
        '--seed', '77',
        '--anchor', '2026-11-26',
        '--batch', '25',
        '--link-existing',
        '--sales-catalog', 'tmp/sales/catalog.json',
        '--dry-run',
      ],
      { cwd: '/work' },
    )
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.options).toMatchObject({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      tier: 'XS',
      profile: 'perf-v1',
      scale: 0.1,
      seed: 77,
      anchor: '2026-11-26',
      batch: 25,
      linkExisting: true,
      salesCatalog: path.resolve('/work', 'tmp/sales/catalog.json'),
      dryRun: true,
    })
    expect(LEDGER_SEED_PERF_USAGE).toContain('mercato ledger seed-perf')
    expect(LEDGER_SEED_PERF_USAGE).toContain('--sales-catalog')
  })

  it('rejects --sales-catalog when --link-existing is omitted and rejects invalid dates', () => {
    const missingLink = parseLedgerSeedPerfOptions([
      '--tenant', TENANT_ID,
      '--org', ORG_ID,
      '--tier', 'XS',
      '--sales-catalog', 'sales.json',
    ])
    expect(missingLink.ok).toBe(false)
    if (!missingLink.ok) {
      expect(missingLink.message).toContain('--sales-catalog requires --link-existing')
    }

    const badDate = parseLedgerSeedPerfOptions([
      '--tenant', TENANT_ID,
      '--org', ORG_ID,
      '--tier', 'XS',
      '--anchor', '2026-02-30',
    ])
    expect(badDate.ok).toBe(false)
  })

  it('returns synthetic mode without querying DB when linkExisting is false', async () => {
    const scope: SeedScope = { tenantId: TENANT_ID, organizationId: ORG_ID }
    const db = createMockDb({ schemaRows: [] })
    const result = await loadLedgerLinkedRefs(db, scope, {
      linkExisting: false,
      salesCatalog: null,
    })
    expect(result).toEqual({
      mode: 'synthetic',
      invoices: [],
      orders: [],
      pools: [],
    })
  })

  it('fails closed when --link-existing finds missing upstream tables or 0 scoped sales rows', async () => {
    const scope: SeedScope = { tenantId: TENANT_ID, organizationId: ORG_ID }

    const missingTableDb = createMockDb({ schemaRows: [] })
    await expect(
      loadLedgerLinkedRefs(missingTableDb, scope, { linkExisting: true, salesCatalog: null }),
    ).rejects.toThrow(/sales_invoices table/i)

    const emptyInvoicesDb = createMockDb({ invoices: [], orders: [{ id: ORDER_1, order_number: 'SO-1', customer_entity_id: CUSTOMER_1 }] })
    await expect(
      loadLedgerLinkedRefs(emptyInvoicesDb, scope, { linkExisting: true, salesCatalog: null }),
    ).rejects.toThrow(/expected at least 1 existing rows in sales_invoices/i)

    const emptyOrdersDb = createMockDb({
      invoices: [
        {
          id: INVOICE_1,
          invoice_number: 'INV-1',
          order_id: ORDER_1,
          currency_code: 'PLN',
          subtotal_net_amount: '100.00',
          tax_total_amount: '23.00',
          grand_total_gross_amount: '123.00',
          issue_date: '2026-08-10',
        },
      ],
      orders: [],
    })
    await expect(
      loadLedgerLinkedRefs(emptyOrdersDb, scope, { linkExisting: true, salesCatalog: null }),
    ).rejects.toThrow(/expected at least 1 existing rows in sales_orders/i)
  })

  it('loads real scoped sales rows, detects checksum drift, and validates --sales-catalog scope', async () => {
    const scope: SeedScope = { tenantId: TENANT_ID, organizationId: ORG_ID }
    const db1 = createMockDb({
      invoices: [
        {
          id: INVOICE_1,
          invoice_number: 'INV-001',
          order_id: ORDER_1,
          currency_code: 'PLN',
          subtotal_net_amount: '1000.00',
          tax_total_amount: '230.00',
          grand_total_gross_amount: '1230.00',
          issue_date: '2026-08-10',
        },
      ],
      orders: [{ id: ORDER_1, order_number: 'SO-001', customer_entity_id: CUSTOMER_1 }],
      invoiceLines: [{ id: LINE_1, invoice_id: INVOICE_1 }],
    })
    const db2 = createMockDb({
      invoices: [
        {
          id: INVOICE_1,
          invoice_number: 'INV-001',
          order_id: ORDER_1,
          currency_code: 'PLN',
          subtotal_net_amount: '1000.00',
          tax_total_amount: '230.00',
          grand_total_gross_amount: '1230.00',
          issue_date: '2026-08-10',
        },
        {
          id: INVOICE_2,
          invoice_number: 'INV-002',
          order_id: ORDER_1,
          currency_code: 'PLN',
          subtotal_net_amount: '500.00',
          tax_total_amount: '115.00',
          grand_total_gross_amount: '615.00',
          issue_date: '2026-08-11',
        },
      ],
      orders: [{ id: ORDER_1, order_number: 'SO-001', customer_entity_id: CUSTOMER_1 }],
      invoiceLines: [{ id: LINE_1, invoice_id: INVOICE_1 }],
    })

    const linked1 = await loadLedgerLinkedRefs(db1, scope, { linkExisting: true, salesCatalog: null })
    const linked2 = await loadLedgerLinkedRefs(db2, scope, { linkExisting: true, salesCatalog: null })

    expect(linked1.mode).toBe('linked')
    expect(linked1.invoices[0]).toMatchObject({
      id: INVOICE_1,
      invoiceNumber: 'INV-001',
      contractorId: CUSTOMER_1,
      lineIds: [LINE_1],
    })
    expect(summarizeLinkedPools(linked1.pools)).toMatchObject({
      sales_invoices: { source: 'database', table: 'sales_invoices', count: 1 },
      sales_orders: { source: 'database', table: 'sales_orders', count: 1 },
      sales_invoice_lines: { source: 'database', table: 'sales_invoice_lines', count: 1 },
    })

    const checksum1 = computeInputsChecksum({
      refs: { base: 'PLN' },
      encryptionEnabled: false,
      extra: { linkedPoolsFingerprint: linkedPoolsFingerprint(linked1.pools) },
    })
    const checksum2 = computeInputsChecksum({
      refs: { base: 'PLN' },
      encryptionEnabled: false,
      extra: { linkedPoolsFingerprint: linkedPoolsFingerprint(linked2.pools) },
    })
    expect(checksum1).not.toBe(checksum2)

    // --sales-catalog validation: rejects wrong scope, accepts valid catalog
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ledger-links-test-'))
    try {
      const badCatalogPath = path.join(tmpDir, 'bad-catalog.json')
      await writeFile(
        badCatalogPath,
        JSON.stringify({
          suite: 'sales',
          tenantId: TENANT_ID,
          organizationId: OTHER_ORG_ID,
          invoices: { ids: [INVOICE_1] },
          orders: { hot: [ORDER_1] },
        }),
      )
      await expect(
        loadLedgerLinkedRefs(db1, scope, { linkExisting: true, salesCatalog: badCatalogPath }),
      ).rejects.toThrow(/scope mismatch/i)

      const goodCatalogPath = path.join(tmpDir, 'good-catalog.json')
      await writeFile(
        goodCatalogPath,
        JSON.stringify({
          suite: 'sales',
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          invoices: { ids: [INVOICE_1] },
          orders: { hot: [ORDER_1] },
        }),
      )
      const linkedFromCatalog = await loadLedgerLinkedRefs(db1, scope, {
        linkExisting: true,
        salesCatalog: goodCatalogPath,
      })
      expect(Object.keys(summarizeLinkedPools(linkedFromCatalog.pools))).toEqual(
        expect.arrayContaining([
          'sales_catalog_invoices',
          'sales_catalog_orders',
          'sales_invoices',
          'sales_orders',
        ]),
      )
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })
})

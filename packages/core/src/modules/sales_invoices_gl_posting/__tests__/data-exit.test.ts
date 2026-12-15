import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import salesInvoicesGlPostingDataExit from '../data-exit'
import salesInvoicesGlPostingPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const INVOICE_ID = '33333333-3333-4333-8333-333333333333'
const INVOICE_LINE_ID = '44444444-4444-4444-8444-444444444444'
const JOURNAL_ENTRY_ID = '55555555-5555-4555-8555-555555555555'
const CONTRACTOR_ID = '66666666-6666-4666-8666-666666666666'
const ACCOUNT_ID = '77777777-7777-4777-8777-777777777777'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

const EXPECTED_ENTITIES = [
  'sales_invoices_gl_posting:sales_invoice_gl_posting',
  'sales_invoices_gl_posting:sales_invoice_line_revenue_account',
]

type SnapshotTable = {
  name: string
  columns: Record<string, { type: string; nullable?: boolean }>
}

function toSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .replace(/__+/g, '_')
    .toLowerCase()
}

function loadGlPostingOrmAndSnapshot() {
  const entitiesPath = path.resolve(__dirname, '../data/entities.ts')
  const snapshotPath = path.resolve(__dirname, '../migrations/.snapshot-open-mercato.json')
  const src = fs.readFileSync(entitiesPath, 'utf8')
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as { tables: SnapshotTable[] }
  const snapshotByTable = new Map(snapshot.tables.map((table) => [table.name, table]))

  const entityRe = /@Entity\(\{\s*tableName:\s*['"]([^'"]+)['"]\s*\}\)[\s\S]*?export class (\w+)/g
  const entities: Array<{ entityId: string; className: string; tableName: string; table: SnapshotTable }> = []
  let match: RegExpExecArray | null
  while ((match = entityRe.exec(src)) !== null) {
    const [, tableName, className] = match
    const table = snapshotByTable.get(tableName)
    if (!table) {
      throw new Error(`Missing migration snapshot table for ${className} (${tableName})`)
    }
    entities.push({
      entityId: `sales_invoices_gl_posting:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('sales_invoices_gl_posting data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, stays inert, and preserves standard export and privacy registration', () => {
    const validated = validateDataExitDeclaration('sales_invoices_gl_posting', salesInvoicesGlPostingDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'sales_invoices_gl_posting', declaration: salesInvoicesGlPostingDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('sales_invoices_gl_posting')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    // Preserve existing privacy registration unchanged.
    expect(salesInvoicesGlPostingPrivacy.dataClasses).toEqual([])
    expect(Object.keys(salesInvoicesGlPostingPrivacy.exemptTables ?? {}).sort()).toEqual([
      'sales_invoice_gl_postings',
      'sales_invoice_line_revenue_accounts',
    ])
  })

  it('covers 100% of sales_invoices_gl_posting ORM entities and migration snapshot tables with strict scoping and safe allowlists', () => {
    const { entities, snapshotTables } = loadGlPostingOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(2)

    const declaredEntities = salesInvoicesGlPostingDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(EXPECTED_ENTITIES)

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(Boolean(entry.table.columns.tenant_id.nullable)).toBe(false)
      expect(physicalColumns.has('organization_id')).toBe(true)
      expect(Boolean(entry.table.columns.organization_id.nullable)).toBe(false)

      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      expect(policy.allowNestedPaths).toBeUndefined()

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toBe('bytea')
        expect(entry.table.columns[field].type).not.toMatch(/^jsonb?$/)
      }
    }
  })

  it('projects sales_invoice_gl_posting and sales_invoice_line_revenue_account rows while omitting tenant_id and unknown columns', () => {
    const posting = projectGdprReturnRecord(
      {
        id: '88888888-8888-4888-8888-888888888881',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        sales_invoice_id: INVOICE_ID,
        journal_entry_id: JOURNAL_ENTRY_ID,
        contractor_id: CONTRACTOR_ID,
        posted_at: '2026-12-10T10:00:00.000Z',
        created_at: '2026-12-10T10:00:00.000Z',
        extra_internal: 'OMIT_EXTRA',
      },
      salesInvoicesGlPostingDataExit.gdprReturn!.entities!['sales_invoices_gl_posting:sales_invoice_gl_posting'],
    )
    expect(posting.projected).toEqual({
      id: '88888888-8888-4888-8888-888888888881',
      organization_id: ORG_ID,
      sales_invoice_id: INVOICE_ID,
      journal_entry_id: JOURNAL_ENTRY_ID,
      contractor_id: CONTRACTOR_ID,
      posted_at: '2026-12-10T10:00:00.000Z',
      created_at: '2026-12-10T10:00:00.000Z',
    })
    expect(posting.omittedFields).toEqual(['extra_internal', 'tenant_id'])
    expect(JSON.stringify(posting.projected)).not.toContain('OMIT_')
    expect(JSON.stringify(posting.projected)).not.toContain(TENANT_ID)

    const revenueAccount = projectGdprReturnRecord(
      {
        id: '88888888-8888-4888-8888-888888888882',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        sales_invoice_line_id: INVOICE_LINE_ID,
        account_id: ACCOUNT_ID,
        created_at: '2026-12-10T10:00:00.000Z',
      },
      salesInvoicesGlPostingDataExit.gdprReturn!.entities![
        'sales_invoices_gl_posting:sales_invoice_line_revenue_account'
      ],
    )
    expect(revenueAccount.projected).toEqual({
      id: '88888888-8888-4888-8888-888888888882',
      organization_id: ORG_ID,
      sales_invoice_line_id: INVOICE_LINE_ID,
      account_id: ACCOUNT_ID,
      created_at: '2026-12-10T10:00:00.000Z',
    })
    expect(revenueAccount.omittedFields).toEqual(['tenant_id'])
  })
})

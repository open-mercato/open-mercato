import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { checkPrivacyCoverage } from '../privacy-coverage'

function writeSnapshot(root: string, moduleId: string, tables: string[]) {
  const migrationsDir = path.join(root, moduleId, 'migrations')
  fs.mkdirSync(migrationsDir, { recursive: true })
  fs.writeFileSync(
    path.join(migrationsDir, '.snapshot-open-mercato.json'),
    JSON.stringify({ tables: tables.map((name) => ({ name })) }),
  )
}

function writePrivacy(root: string, moduleId: string, declaration: unknown) {
  const modDir = path.join(root, moduleId)
  fs.mkdirSync(modDir, { recursive: true })
  fs.writeFileSync(
    path.join(modDir, 'privacy.js'),
    `module.exports = { default: ${JSON.stringify(declaration)} };\n`,
  )
}

describe('checkPrivacyCoverage', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-privacy-cov-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('passes when all tables are claimed with identifierKinds or exempt', async () => {
    writeSnapshot(tmpDir, 'contacts', ['contacts', 'contact_settings'])
    writePrivacy(tmpDir, 'contacts', {
      dataClasses: [
        {
          id: 'contacts.records',
          subjectKinds: ['customers:person'],
          tables: ['contacts'],
          handler: 'contactsPrivacyHandler',
          eraseMode: 'delete',
          identifierKinds: ['email', 'person_id'],
        },
      ],
      exemptTables: {
        contact_settings: { reason: 'Module settings; no personal data' },
      },
    })

    const report = await checkPrivacyCoverage({ moduleRoots: [tmpDir] })
    expect(report.ok).toBe(true)
    expect(report.claimedTables).toBe(1)
    expect(report.exemptTables).toBe(1)
  })

  it('flags unclaimed tables, stale claims, stale baseline entries and baseline cap', async () => {
    writeSnapshot(tmpDir, 'orders', ['orders', 'order_notes'])
    writePrivacy(tmpDir, 'orders', {
      dataClasses: [
        {
          id: 'orders.records',
          subjectKinds: ['customers:person'],
          tables: ['orders', 'missing_table'],
          handler: 'ordersPrivacyHandler',
          eraseMode: 'anonymize',
          identifierKinds: ['person_id'],
        },
      ],
    })

    const baselinePath = path.join(tmpDir, 'baseline.json')
    fs.writeFileSync(baselinePath, JSON.stringify(['orders:orders', 'ghost:gone_table']))

    const report = await checkPrivacyCoverage({
      moduleRoots: [tmpDir],
      baselinePath,
      maxBaseline: 1,
    })

    expect(report.ok).toBe(false)
    const codes = report.violations.map((v) => v.code)
    expect(codes).toContain('unclaimed_table')
    expect(codes).toContain('unknown_claimed_table')
    expect(codes).toContain('stale_baseline_entry')
    expect(codes).toContain('baseline_limit_exceeded')
  })

  it('flags data classes with subjectKinds but no identifierKinds', async () => {
    writeSnapshot(tmpDir, 'members', ['members'])
    writePrivacy(tmpDir, 'members', {
      dataClasses: [
        {
          id: 'members.records',
          subjectKinds: ['customers:person'],
          tables: ['members'],
          handler: 'membersPrivacyHandler',
          eraseMode: 'delete',
        },
      ],
    })

    const report = await checkPrivacyCoverage({ moduleRoots: [tmpDir] })
    expect(report.ok).toBe(false)
    expect(report.violations.map((v) => v.code)).toContain('missing_identifier_kinds')
  })

  it('passes for derived-store-only post_erase modules with no SQL tables', async () => {
    writePrivacy(tmpDir, 'search', {
      dataClasses: [
        {
          id: 'search.indexes',
          subjectKinds: [],
          tables: [],
          handler: 'searchPrivacyHandler',
          eraseMode: 'delete',
          erasePhase: 'post_erase',
          eraseOrder: 50,
          capabilities: ['post_erase'],
          derivedStores: ['meilisearch', 'vector_index', 'search_tokens'],
        },
      ],
    })

    const report = await checkPrivacyCoverage({ moduleRoots: [tmpDir] })
    expect(report.ok).toBe(true)
    expect(report.modulesChecked).toBe(1)
    expect(report.tablesChecked).toBe(0)
  })
})

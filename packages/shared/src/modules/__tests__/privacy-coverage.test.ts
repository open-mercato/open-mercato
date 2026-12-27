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

describe('retention and tenant purge coverage', () => {
  let root: string
  const dataClass = {
    id: 'records.entries',
    subjectKinds: [],
    tables: ['record_entries'],
    handler: 'recordsPrivacy',
    eraseMode: 'delete',
  }
  const schedule = { key: 'records:prune', name: 'Prune records', tables: ['record_entries'] }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'om-privacy-retention-'))
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('requires declarations only for detected modules in strict mode', async () => {
    for (const [moduleId, file, source] of [
      ['adapter', 'index.mts', 'export const metadata = {}'],
      ['entities', 'data/entities.js', 'export const entities = []'],
      ['helpers', 'index.ts', 'export const helper = () => true'],
    ]) {
      const filePath = path.join(root, moduleId, file)
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(filePath, source)
    }
    writeSnapshot(root, 'empty_snapshot', [])
    writePrivacy(root, 'declared', { dataClasses: [] })

    expect((await checkPrivacyCoverage({ moduleRoots: [root] })).ok).toBe(true)
    const strict = await checkPrivacyCoverage({ moduleRoots: [root], requirePrivacyFile: true })
    expect(strict.violations).toEqual(['adapter', 'empty_snapshot', 'entities'].map((moduleId) =>
      expect.objectContaining({ code: 'missing_privacy_declaration', moduleId }),
    ))
  })

  it.each([
    [{}, 'missing_retention_policy'],
    [{ retentionSetting: 'records.days' }, 'missing_retention_capability'],
    [{ retentionPolicy: { mode: 'configurable' } }, 'invalid_retention_policy'],
    [{ retentionPolicy: { mode: 'operational' } }, 'invalid_retention_policy'],
    [{ retentionMinDays: 30 }, 'invalid_retention_policy'],
    [{
      retentionSetting: 'records.days',
      capabilities: ['retention'],
      retentionMinDays: 30,
      retentionRecommendedDays: 29,
    }, 'invalid_retention_policy'],
    [{ retentionPolicy: { mode: 'operational', scheduleKeys: ['records:unknown'] } }, 'unknown_retention_schedule_key'],
  ])('reports a focused coverage violation for class metadata %j', async (fields, code) => {
    writeSnapshot(root, 'records', ['record_entries'])
    writePrivacy(root, 'records', { dataClasses: [{ ...dataClass, ...fields }], operationalRetention: [schedule] })
    const options = { moduleRoots: [root], requireRetentionPolicy: true }
    expect((await checkPrivacyCoverage(options)).violations).toContainEqual(
      expect.objectContaining({ code, moduleId: 'records' }),
    )
    if (code === 'missing_retention_policy') {
      expect((await checkPrivacyCoverage({ moduleRoots: [root] })).ok).toBe(true)
    }
  })

  it('validates retention schedule references and purge table ownership against the declaring snapshot', async () => {
    writeSnapshot(root, 'records', ['record_entries'])
    writeSnapshot(root, 'other', ['other_entries'])
    writePrivacy(root, 'other', { dataClasses: [], exemptTables: { other_entries: { reason: 'Shared metadata' } } })
    writePrivacy(root, 'records', {
      dataClasses: [{ ...dataClass, retentionPolicy: { mode: 'operational', scheduleKeys: [schedule.key] } }],
      operationalRetention: [{ ...schedule, tables: ['other_entries'] }],
      tenantPurge: { other_entries: { kind: 'global', reason: 'Foreign table' } },
    })
    expect((await checkPrivacyCoverage({ moduleRoots: [root], requireRetentionPolicy: true })).violations)
      .toEqual([
        expect.objectContaining({ code: 'unknown_retention_table', table: 'other_entries' }),
        expect.objectContaining({ code: 'unknown_tenant_purge_table', table: 'other_entries' }),
      ])
  })

  it('reports repeated schedule keys', async () => {
    writePrivacy(root, 'records', { dataClasses: [], operationalRetention: [schedule, schedule] })
    expect((await checkPrivacyCoverage({ moduleRoots: [root] })).violations).toContainEqual(
      expect.objectContaining({ code: 'duplicate_retention_schedule_key', moduleId: 'records' }),
    )
  })
})

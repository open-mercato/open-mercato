import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import translationsDataExit from '../data-exit'
import translationsPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const TRANSLATION_ID = '55555555-5555-4555-8555-555555555551'
const TARGET_RECORD_ID = '66666666-6666-4666-8666-666666666661'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

type SnapshotColumn = {
  type: string
  nullable?: boolean
}

type SnapshotTable = {
  name: string
  columns: Record<string, SnapshotColumn>
}

function toSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .replace(/__+/g, '_')
    .toLowerCase()
}

function loadTranslationsOrmAndSnapshot() {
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
      entityId: `translations:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

function collectRuntimeSourceFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === '__integration__' || entry.name === 'migrations') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...collectRuntimeSourceFiles(full))
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      results.push(full)
    }
  }
  return results
}

describe('translations data-exit GDPR return declaration', () => {
  it('validates against the shared contract, stays inert, and preserves standard export parity and privacy registration', () => {
    const validated = validateDataExitDeclaration('translations', translationsDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'translations', declaration: translationsDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('translations')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/@open-mercato\/enterprise/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(translationsPrivacy.dataClasses).toEqual([])
    expect(translationsPrivacy.exemptTables).toEqual({
      entity_translations: expect.objectContaining({ reason: expect.any(String) }),
      entity_translation_reindex_outbox: expect.objectContaining({ reason: expect.any(String) }),
    })
  })

  it('accounts for every translations table while exporting only safe translation metadata', () => {
    const { entities, snapshotTables } = loadTranslationsOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities.map(({ tableName }) => tableName).sort()).toEqual([
      'entity_translation_reindex_outbox',
      'entity_translations',
    ])

    const declaredEntities = translationsDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities)).toEqual(['translations:entity_translation'])

    const entry = entities.find(({ entityId }) => entityId === 'translations:entity_translation')!
    const physicalColumns = new Set(Object.keys(entry.table.columns))

    // Nullable tenant_id (instance rows never exported) and nullable organization_id
    // (org runs strictly isolated to organization_id = ? without leaking tenant-shared rows).
    expect(physicalColumns.has('tenant_id')).toBe(true)
    expect(physicalColumns.has('organization_id')).toBe(true)
    expect(Boolean(entry.table.columns.tenant_id.nullable)).toBe(true)
    expect(Boolean(entry.table.columns.organization_id.nullable)).toBe(true)

    const policy = declaredEntities['translations:entity_translation']
    expect(policy.allowNestedPaths).toBeUndefined()

    for (const field of policy.allowFields) {
      expect(physicalColumns.has(field)).toBe(true)
      expect(field).not.toBe('tenant_id')
      expect(field).not.toBe('translations')
      expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
      expect(entry.table.columns[field].type).not.toBe('bytea')
      expect(entry.table.columns[field].type).not.toMatch(/^jsonb?$/)
    }
  })

  it('projects entity_translation metadata while omitting dynamic locale/field JSONB maps and tenant_id', () => {
    const policy = translationsDataExit.gdprReturn!.entities!['translations:entity_translation']

    const orgScopedRow = projectGdprReturnRecord(
      {
        id: TRANSLATION_ID,
        entity_type: 'catalog:catalog_product',
        entity_id: TARGET_RECORD_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        translations: {
          en: { title: 'Widget', secret: 'OMIT_SECRET_FIELD' },
          'en-US': { title: 'US Widget', description: 'OMIT_DYNAMIC_LOCALE_TEXT' },
          pl: { title: 'Widżet' },
        },
        created_at: '2026-11-10T10:00:00.000Z',
        updated_at: '2026-12-01T12:00:00.000Z',
        extra_column: 'OMIT_EXTRA',
      },
      policy,
    )

    expect(orgScopedRow.projected).toEqual({
      id: TRANSLATION_ID,
      entity_type: 'catalog:catalog_product',
      entity_id: TARGET_RECORD_ID,
      organization_id: ORG_ID,
      created_at: '2026-11-10T10:00:00.000Z',
      updated_at: '2026-12-01T12:00:00.000Z',
    })
    expect(orgScopedRow.omittedFields).toEqual(['extra_column', 'tenant_id', 'translations'])
    expect(orgScopedRow.omittedNestedPaths).toEqual([])
    const serialized = JSON.stringify(orgScopedRow.projected)
    expect(serialized).not.toContain('OMIT_SECRET_FIELD')
    expect(serialized).not.toContain('OMIT_DYNAMIC_LOCALE_TEXT')
    expect(serialized).not.toContain('OMIT_EXTRA')
    expect(serialized).not.toContain(TENANT_ID)

    const tenantSharedRow = projectGdprReturnRecord(
      {
        id: TRANSLATION_ID,
        entity_type: 'dictionaries:dictionary_entry',
        entity_id: TARGET_RECORD_ID,
        organization_id: null,
        tenant_id: TENANT_ID,
        translations: {
          de: { label: 'Aktiv' },
        },
        created_at: '2026-11-10T10:00:00.000Z',
        updated_at: '2026-12-01T12:00:00.000Z',
      },
      policy,
    )
    expect(tenantSharedRow.projected.organization_id).toBeNull()
    expect(tenantSharedRow.omittedFields).toEqual(['tenant_id', 'translations'])
  })

  it('verifies translations owns no out-of-database storage-driver files requiring externalObjects', () => {
    expect(translationsDataExit.gdprReturn?.externalObjects).toBeUndefined()

    const moduleRoot = path.resolve(__dirname, '..')
    const runtimeFiles = collectRuntimeSourceFiles(moduleRoot)
    expect(runtimeFiles.length).toBeGreaterThan(0)

    for (const file of runtimeFiles) {
      const src = fs.readFileSync(file, 'utf8')
      expect(src).not.toMatch(/\bStorageDriver\b|\bstorageDriverFactory\b|\battachmentService\b/)
      expect(src).not.toMatch(/\bwriteFile(?:Sync)?\b|\bcreateWriteStream\b/)
    }
  })
})

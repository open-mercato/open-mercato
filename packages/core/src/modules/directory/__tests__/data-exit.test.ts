import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import directoryDataExit from '../data-exit'
import directoryPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ROOT_ORG_ID = '22222222-2222-4222-8222-222222222221'
const CHILD_ORG_ID = '22222222-2222-4222-8222-222222222222'
const GRANDCHILD_ORG_ID = '22222222-2222-4222-8222-222222222223'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/
const ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS = new Set([
  'ancestor_ids',
  'child_ids',
  'descendant_ids',
])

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

function loadDirectoryOrmAndSnapshot() {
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
      entityId: `directory:${toSnake(className)}`,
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

describe('directory data-exit GDPR return declaration', () => {
  it('validates against the shared contract, stays inert, and preserves standard export parity and privacy registration', () => {
    const validated = validateDataExitDeclaration('directory', directoryDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'directory', declaration: directoryDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('directory')

    expect(validated.strategies).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()
    expect(Object.keys(validated.exclude ?? {})).toEqual(['directory:tenant'])
    expect(validated.exclude?.['directory:tenant']?.reason.length).toBeGreaterThan(20)

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/@open-mercato\/enterprise/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(directoryPrivacy.dataClasses).toEqual([])
    expect(Object.keys(directoryPrivacy.exemptTables ?? {}).sort()).toEqual([
      'organizations',
      'tenants',
    ])
  })

  it('classifies 100% of directory ORM entities and snapshot tables with disjoint policies and exact scope semantics', () => {
    const { entities, snapshotTables } = loadDirectoryOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(2)

    const declaredEntities = directoryDataExit.gdprReturn?.entities ?? {}
    const excludedEntities = directoryDataExit.exclude ?? {}
    const declaredIds = Object.keys(declaredEntities)
    const excludedIds = Object.keys(excludedEntities)

    expect(declaredIds.filter((id) => id in excludedEntities)).toEqual([])
    expect([...declaredIds, ...excludedIds].sort()).toEqual(
      entities.map((entry) => entry.entityId).sort(),
    )
    expect(declaredIds).toEqual(['directory:organization'])
    expect(excludedIds).toEqual(['directory:tenant'])

    const tenantEntry = entities.find((entry) => entry.tableName === 'tenants')!
    const tenantCols = new Set(Object.keys(tenantEntry.table.columns))
    expect(tenantCols.has('tenant_id')).toBe(false)
    expect(tenantCols.has('organization_id')).toBe(false)

    const orgEntry = entities.find((entry) => entry.tableName === 'organizations')!
    const orgCols = new Set(Object.keys(orgEntry.table.columns))
    // Non-null tenant_id and no organization_id: exported in tenant scope,
    // automatically policy-exempt as tenant_only_in_organization_scope in org scope.
    expect(orgCols.has('tenant_id')).toBe(true)
    expect(Boolean(orgEntry.table.columns.tenant_id.nullable)).toBe(false)
    expect(orgCols.has('organization_id')).toBe(false)

    const orgPolicy = declaredEntities['directory:organization']
    expect(orgPolicy.allowNestedPaths).toBeUndefined()
    for (const field of orgPolicy.allowFields) {
      expect(orgCols.has(field)).toBe(true)
      expect(field).not.toBe('tenant_id')
      expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
      expect(orgEntry.table.columns[field].type).not.toBe('bytea')
      if (/^jsonb?$/.test(orgEntry.table.columns[field].type)) {
        expect(ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS.has(field)).toBe(true)
      }
    }
  })

  it('projects organization hierarchy, branding, and primitive UUID arrays while omitting tenant_id and unreviewed fields', () => {
    const result = projectGdprReturnRecord(
      {
        id: CHILD_ORG_ID,
        tenant_id: TENANT_ID,
        name: 'Acme Europe',
        slug: 'acme-europe',
        logo_url: '/api/attachments/image/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/logo.png?width=320',
        logo_preserve_aspect_ratio: true,
        is_active: true,
        parent_id: ROOT_ORG_ID,
        root_id: ROOT_ORG_ID,
        tree_path: `${ROOT_ORG_ID}/${CHILD_ORG_ID}`,
        depth: 1,
        ancestor_ids: [ROOT_ORG_ID],
        child_ids: [GRANDCHILD_ORG_ID],
        descendant_ids: [GRANDCHILD_ORG_ID],
        created_at: '2026-11-01T08:00:00.000Z',
        updated_at: '2026-12-01T09:00:00.000Z',
        deleted_at: null,
        unexpected_column: 'OMIT_UNEXPECTED',
      },
      directoryDataExit.gdprReturn!.entities!['directory:organization'],
    )

    expect(result.projected).toEqual({
      id: CHILD_ORG_ID,
      name: 'Acme Europe',
      slug: 'acme-europe',
      logo_url: '/api/attachments/image/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/logo.png?width=320',
      logo_preserve_aspect_ratio: true,
      is_active: true,
      parent_id: ROOT_ORG_ID,
      root_id: ROOT_ORG_ID,
      tree_path: `${ROOT_ORG_ID}/${CHILD_ORG_ID}`,
      depth: 1,
      ancestor_ids: [ROOT_ORG_ID],
      child_ids: [GRANDCHILD_ORG_ID],
      descendant_ids: [GRANDCHILD_ORG_ID],
      created_at: '2026-11-01T08:00:00.000Z',
      updated_at: '2026-12-01T09:00:00.000Z',
      deleted_at: null,
    })
    expect(result.omittedFields).toEqual(['tenant_id', 'unexpected_column'])
    expect(result.omittedNestedPaths).toEqual([])
    const serialized = JSON.stringify(result.projected)
    expect(serialized).not.toContain(TENANT_ID)
    expect(serialized).not.toContain('OMIT_UNEXPECTED')
  })

  it('fails closed if an allowlisted hierarchy JSONB column ever carries an opaque plain object', () => {
    const result = projectGdprReturnRecord(
      {
        id: CHILD_ORG_ID,
        tenant_id: TENANT_ID,
        name: 'Acme Europe',
        slug: 'acme-europe',
        logo_url: null,
        logo_preserve_aspect_ratio: false,
        is_active: true,
        parent_id: null,
        root_id: CHILD_ORG_ID,
        tree_path: CHILD_ORG_ID,
        depth: 0,
        ancestor_ids: { unexpected: 'OMIT_OBJECT' },
        child_ids: [],
        descendant_ids: [],
        created_at: '2026-11-01T08:00:00.000Z',
        updated_at: '2026-12-01T09:00:00.000Z',
        deleted_at: null,
      },
      directoryDataExit.gdprReturn!.entities!['directory:organization'],
    )

    expect(result.projected).not.toHaveProperty('ancestor_ids')
    expect(result.omittedFields).toEqual(['ancestor_ids', 'tenant_id'])
    expect(JSON.stringify(result.projected)).not.toContain('OMIT_OBJECT')
  })

  it('verifies directory owns no out-of-database storage-driver files requiring externalObjects', () => {
    expect(directoryDataExit.gdprReturn?.externalObjects).toBeUndefined()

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

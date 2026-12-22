import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import featureTogglesDataExit from '../data-exit'
import featureTogglesPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const TOGGLE_ID = '33333333-3333-4333-8333-333333333331'
const OVERRIDE_ID = '44444444-4444-4444-8444-444444444441'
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

function loadFeatureTogglesOrmAndSnapshot() {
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
      entityId: `feature_toggles:${toSnake(className)}`,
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

describe('feature_toggles data-exit GDPR return declaration', () => {
  it('validates against the shared contract, stays inert, and preserves standard export parity and privacy registration', () => {
    const validated = validateDataExitDeclaration('feature_toggles', featureTogglesDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'feature_toggles', declaration: featureTogglesDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('feature_toggles')

    expect(validated.strategies).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()
    expect(Object.keys(validated.exclude ?? {})).toEqual(['feature_toggles:feature_toggle'])
    expect(validated.exclude?.['feature_toggles:feature_toggle']?.reason.length).toBeGreaterThan(20)

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/@open-mercato\/enterprise/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(featureTogglesPrivacy.dataClasses).toEqual([])
    expect(Object.keys(featureTogglesPrivacy.exemptTables ?? {}).sort()).toEqual([
      'feature_toggle_overrides',
      'feature_toggles',
    ])
  })

  it('classifies 100% of feature_toggles ORM entities and snapshot tables with disjoint policies and exact scope semantics', () => {
    const { entities, snapshotTables } = loadFeatureTogglesOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(2)

    const declaredEntities = featureTogglesDataExit.gdprReturn?.entities ?? {}
    const excludedEntities = featureTogglesDataExit.exclude ?? {}
    const declaredIds = Object.keys(declaredEntities)
    const excludedIds = Object.keys(excludedEntities)

    expect(declaredIds.filter((id) => id in excludedEntities)).toEqual([])
    expect([...declaredIds, ...excludedIds].sort()).toEqual(
      entities.map((entry) => entry.entityId).sort(),
    )
    expect(declaredIds).toEqual(['feature_toggles:feature_toggle_override'])
    expect(excludedIds).toEqual(['feature_toggles:feature_toggle'])

    const globalEntry = entities.find((entry) => entry.tableName === 'feature_toggles')!
    const globalCols = new Set(Object.keys(globalEntry.table.columns))
    expect(globalCols.has('tenant_id')).toBe(false)
    expect(globalCols.has('organization_id')).toBe(false)

    const overrideEntry = entities.find((entry) => entry.tableName === 'feature_toggle_overrides')!
    const overrideCols = new Set(Object.keys(overrideEntry.table.columns))
    // Tenant-only table (non-null tenant_id, no organization_id): exported in tenant scope,
    // automatically policy-exempt as tenant_only_in_organization_scope in org scope.
    expect(overrideCols.has('tenant_id')).toBe(true)
    expect(Boolean(overrideEntry.table.columns.tenant_id.nullable)).toBe(false)
    expect(overrideCols.has('organization_id')).toBe(false)

    const policy = declaredEntities['feature_toggles:feature_toggle_override']
    expect(policy.allowNestedPaths).toBeUndefined()
    for (const field of policy.allowFields) {
      expect(overrideCols.has(field)).toBe(true)
      expect(field).not.toBe('tenant_id')
      expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
      expect(overrideEntry.table.columns[field].type).not.toBe('bytea')
    }
  })

  it('projects scalar and primitive-array toggle overrides while failing closed on unreviewed JSON objects', () => {
    const policy = featureTogglesDataExit.gdprReturn!.entities!['feature_toggles:feature_toggle_override']

    const booleanRow = projectGdprReturnRecord(
      {
        id: OVERRIDE_ID,
        toggle_id: TOGGLE_ID,
        tenant_id: TENANT_ID,
        value: true,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        extra_column: 'OMIT_EXTRA',
      },
      policy,
    )
    expect(booleanRow.projected).toEqual({
      id: OVERRIDE_ID,
      toggle_id: TOGGLE_ID,
      value: true,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
    })
    expect(booleanRow.omittedFields).toEqual(['extra_column', 'tenant_id'])

    const stringRow = projectGdprReturnRecord(
      {
        id: OVERRIDE_ID,
        toggle_id: TOGGLE_ID,
        tenant_id: TENANT_ID,
        value: 'Free shipping over $50',
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      policy,
    )
    expect(stringRow.projected.value).toBe('Free shipping over $50')
    expect(stringRow.omittedFields).toEqual(['tenant_id'])

    const numberRow = projectGdprReturnRecord(
      {
        id: OVERRIDE_ID,
        toggle_id: TOGGLE_ID,
        tenant_id: TENANT_ID,
        value: 2500,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      policy,
    )
    expect(numberRow.projected.value).toBe(2500)
    expect(numberRow.omittedFields).toEqual(['tenant_id'])

    const primitiveArrayRow = projectGdprReturnRecord(
      {
        id: OVERRIDE_ID,
        toggle_id: TOGGLE_ID,
        tenant_id: TENANT_ID,
        value: ['beta-a', 'beta-b'],
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      policy,
    )
    expect(primitiveArrayRow.projected.value).toEqual(['beta-a', 'beta-b'])
    expect(primitiveArrayRow.omittedFields).toEqual(['tenant_id'])

    // Unreviewed plain JSON objects (type = 'json' toggle overrides) are omitted fail-closed.
    const opaqueObjectRow = projectGdprReturnRecord(
      {
        id: OVERRIDE_ID,
        toggle_id: TOGGLE_ID,
        tenant_id: TENANT_ID,
        value: {
          email: 'support@example.com',
          webhookSecret: 'OMIT_TOGGLE_SECRET',
        },
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      policy,
    )
    expect(opaqueObjectRow.projected).toEqual({
      id: OVERRIDE_ID,
      toggle_id: TOGGLE_ID,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
    })
    expect(opaqueObjectRow.omittedFields).toEqual(['tenant_id', 'value'])
    expect(opaqueObjectRow.omittedNestedPaths).toEqual([])
    const serialized = JSON.stringify(opaqueObjectRow.projected)
    expect(serialized).not.toContain('OMIT_TOGGLE_SECRET')
    expect(serialized).not.toContain(TENANT_ID)
  })

  it('verifies feature_toggles owns no out-of-database storage-driver files requiring externalObjects', () => {
    expect(featureTogglesDataExit.gdprReturn?.externalObjects).toBeUndefined()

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

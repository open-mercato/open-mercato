import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import entitiesDataExit from '../data-exit'
import entitiesPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const RECORD_ID = '33333333-3333-4333-8333-333333333333'
const DICT_ID = '44444444-4444-4444-8444-444444444444'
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

function loadEntitiesOrmAndSnapshot() {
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
      entityId: `entities:${toSnake(className)}`,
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

describe('entities data-exit GDPR return declaration', () => {
  it('validates against the shared contract, stays inert, and preserves standard export parity and privacy registration', () => {
    const validated = validateDataExitDeclaration('entities', entitiesDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'entities', declaration: entitiesDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('entities')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/@open-mercato\/enterprise/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(entitiesPrivacy.dataClasses.map((entry) => entry.id)).toEqual([
      'entities.custom_field_values',
      'entities.custom_entity_records',
    ])
    expect(Object.keys(entitiesPrivacy.exemptTables ?? {}).sort()).toEqual([
      'custom_entities',
      'custom_field_defs',
      'custom_field_entity_configs',
      'encryption_maps',
    ])
  })

  it('classifies 100% of entities ORM tables with strict scope isolation and no opaque JSONB in allowFields', () => {
    const { entities, snapshotTables } = loadEntitiesOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(6)

    const declaredEntities = entitiesDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(
      entities.map((entry) => entry.entityId).sort(),
    )

    for (const entry of entities) {
      const cols = new Set(Object.keys(entry.table.columns))
      expect(cols.has('tenant_id')).toBe(true)
      expect(cols.has('organization_id')).toBe(true)

      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      for (const field of policy.allowFields) {
        expect(cols.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toBe('bytea')
        expect(entry.table.columns[field].type).not.toMatch(/^jsonb?$/)
      }
      for (const [nestedCol, paths] of Object.entries(policy.allowNestedPaths ?? {})) {
        expect(cols.has(nestedCol)).toBe(true)
        expect(entry.table.columns[nestedCol].type).toMatch(/^jsonb?$/)
        expect(paths.length).toBeGreaterThan(0)
        for (const pathExpr of paths) {
          for (const segment of pathExpr.split('.')) {
            expect(SECRET_COLUMN_PATTERN.test(segment)).toBe(false)
          }
        }
      }
    }

    // Explicit fail-closed omissions for dynamic/opaque JSONB payloads
    expect(declaredEntities['entities:custom_entity_storage'].allowFields).not.toContain('doc')
    expect(declaredEntities['entities:custom_entity_storage'].allowNestedPaths).toBeUndefined()
    expect(declaredEntities['entities:custom_entity_storage'].dynamicNestedColumns).toEqual(['doc'])
    expect(typeof declaredEntities['entities:custom_entity_storage'].resolveDynamicNestedPaths).toBe('function')
    expect(declaredEntities['entities:custom_entity'].allowNestedPaths?.privacy_policy_json).toEqual(
      expect.arrayContaining(['classification', 'ownerSubjectKind', 'ownerFieldKey', 'eraseMode', 'gdprReturnFieldKeys']),
    )
    expect(declaredEntities['entities:encryption_map'].allowFields).not.toContain('fields_json')
    expect(declaredEntities['entities:encryption_map'].allowNestedPaths).toBeUndefined()
  })

  it('projects custom_entities and custom_field_values while omitting tenant_id and unexpected columns', () => {
    const entityResult = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        entity_id: 'custom:equipment_record',
        label: 'Equipment Record',
        description: 'Synthetic equipment registry',
        label_field: 'serial_code',
        default_editor: 'plain',
        show_in_sidebar: true,
        access_restricted: true,
        privacy_policy_json: {
          classification: 'no_personal_data',
          reason: 'Equipment registry without personal data',
          gdprReturnFieldKeys: ['serial_code'],
          unexpectedNested: 'OMIT_PRIVACY_EXTRA',
        },
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        is_active: true,
        created_at: '2026-11-01T08:00:00.000Z',
        updated_at: '2026-12-01T09:00:00.000Z',
        deleted_at: null,
        unexpected_column: 'OMIT_UNEXPECTED',
      },
      entitiesDataExit.gdprReturn!.entities!['entities:custom_entity'],
    )

    expect(entityResult.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      entity_id: 'custom:equipment_record',
      label: 'Equipment Record',
      description: 'Synthetic equipment registry',
      label_field: 'serial_code',
      default_editor: 'plain',
      show_in_sidebar: true,
      access_restricted: true,
      privacy_policy_json: {
        classification: 'no_personal_data',
        reason: 'Equipment registry without personal data',
        gdprReturnFieldKeys: ['serial_code'],
      },
      organization_id: ORG_ID,
      is_active: true,
      created_at: '2026-11-01T08:00:00.000Z',
      updated_at: '2026-12-01T09:00:00.000Z',
      deleted_at: null,
    })
    expect(entityResult.omittedFields).toEqual(['tenant_id', 'unexpected_column'])
    expect(entityResult.omittedNestedPaths).toEqual(['privacy_policy_json.unexpectedNested'])
    expect(JSON.stringify(entityResult.projected)).not.toContain(TENANT_ID)
    expect(JSON.stringify(entityResult.projected)).not.toContain('OMIT_PRIVACY_EXTRA')

    const valueResult = projectGdprReturnRecord(
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        entity_id: 'customers:customer_entity',
        record_id: RECORD_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        field_key: 'tax_reference',
        value_text: 'SYNTH-TAX-001',
        value_multiline: null,
        value_int: null,
        value_float: null,
        value_bool: null,
        created_at: '2026-11-15T10:00:00.000Z',
        deleted_at: null,
      },
      entitiesDataExit.gdprReturn!.entities!['entities:custom_field_value'],
    )

    expect(valueResult.projected).toEqual({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      entity_id: 'customers:customer_entity',
      record_id: RECORD_ID,
      organization_id: ORG_ID,
      field_key: 'tax_reference',
      value_text: 'SYNTH-TAX-001',
      value_multiline: null,
      value_int: null,
      value_float: null,
      value_bool: null,
      created_at: '2026-11-15T10:00:00.000Z',
      deleted_at: null,
    })
    expect(valueResult.omittedFields).toEqual(['tenant_id'])
  })

  it('projects reviewed config_json leaf paths on custom_field_defs and custom_field_entity_configs and omits unreviewed keys', () => {
    const defResult = projectGdprReturnRecord(
      {
        id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        entity_id: 'customers:customer_entity',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        key: 'loyalty_tier',
        kind: 'select',
        config_json: {
          label: 'Loyalty Tier',
          description: 'Customer tier code',
          options: ['bronze', 'silver', 'gold'],
          optionsUrl: '/api/example/tiers',
          multi: false,
          required: true,
          filterable: true,
          formEditable: true,
          listVisible: true,
          priority: 10,
          encrypted: true,
          privacyIdentifierKind: 'national_id',
          dictionaryId: DICT_ID,
          fieldset: 'profile',
          fieldsets: ['profile', 'billing'],
          group: {
            code: 'identity',
            title: 'Identity',
            hint: 'Synthetic hint',
            internalSecret: 'OMIT_GROUP_EXTRA',
          },
          validation: [{ rule: 'required', message: 'OMIT_VALIDATION_RULE' }],
          sourceMetadata: { provider: 'OMIT_SOURCE_META' },
          arbitraryPassthrough: 'OMIT_PASSTHROUGH',
        },
        is_active: true,
        created_at: '2026-11-01T08:00:00.000Z',
        updated_at: '2026-12-01T09:00:00.000Z',
        deleted_at: null,
      },
      entitiesDataExit.gdprReturn!.entities!['entities:custom_field_def'],
    )

    expect(defResult.projected).toEqual({
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      entity_id: 'customers:customer_entity',
      organization_id: ORG_ID,
      key: 'loyalty_tier',
      kind: 'select',
      config_json: {
        label: 'Loyalty Tier',
        description: 'Customer tier code',
        options: ['bronze', 'silver', 'gold'],
        optionsUrl: '/api/example/tiers',
        multi: false,
        required: true,
        filterable: true,
        formEditable: true,
        listVisible: true,
        priority: 10,
        encrypted: true,
        privacyIdentifierKind: 'national_id',
        dictionaryId: DICT_ID,
        fieldset: 'profile',
        fieldsets: ['profile', 'billing'],
        group: {
          code: 'identity',
          title: 'Identity',
          hint: 'Synthetic hint',
        },
      },
      is_active: true,
      created_at: '2026-11-01T08:00:00.000Z',
      updated_at: '2026-12-01T09:00:00.000Z',
      deleted_at: null,
    })
    expect(defResult.omittedFields).toEqual(['tenant_id'])
    expect(defResult.omittedNestedPaths).toEqual([
      'config_json.arbitraryPassthrough',
      'config_json.group.internalSecret',
      'config_json.sourceMetadata.provider',
      'config_json.validation',
    ])
    const serializedDef = JSON.stringify(defResult.projected)
    expect(serializedDef).not.toContain('OMIT_GROUP_EXTRA')
    expect(serializedDef).not.toContain('OMIT_VALIDATION_RULE')
    expect(serializedDef).not.toContain('OMIT_SOURCE_META')
    expect(serializedDef).not.toContain('OMIT_PASSTHROUGH')

    const entityCfgResult = projectGdprReturnRecord(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        entity_id: 'customers:customer_entity',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        config_json: {
          singleFieldsetPerRecord: true,
          fieldsets: [{ code: 'default', label: 'Default', groups: [{ code: 'main' }] }],
          extraKey: 'OMIT_CFG_EXTRA',
        },
        is_active: true,
        created_at: '2026-11-01T08:00:00.000Z',
        updated_at: '2026-12-01T09:00:00.000Z',
        deleted_at: null,
      },
      entitiesDataExit.gdprReturn!.entities!['entities:custom_field_entity_config'],
    )

    expect(entityCfgResult.projected).toEqual({
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      entity_id: 'customers:customer_entity',
      organization_id: ORG_ID,
      config_json: {
        singleFieldsetPerRecord: true,
      },
      is_active: true,
      created_at: '2026-11-01T08:00:00.000Z',
      updated_at: '2026-12-01T09:00:00.000Z',
      deleted_at: null,
    })
    expect(entityCfgResult.omittedFields).toEqual(['tenant_id'])
    expect(entityCfgResult.omittedNestedPaths).toEqual([
      'config_json.extraKey',
      'config_json.fieldsets',
    ])
  })

  it('omits dynamic custom_entities_storage.doc and encryption_maps.fields_json fail-closed', () => {
    const storageResult = projectGdprReturnRecord(
      {
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        entity_type: 'example:calendar_entity',
        entity_id: RECORD_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        doc: {
          title: 'OMIT_DYNAMIC_DOC',
          nested: { secretNote: 'OMIT_DYNAMIC_SECRET' },
        },
        anonymized_at: null,
        created_at: '2026-11-01T08:00:00.000Z',
        updated_at: '2026-12-01T09:00:00.000Z',
        deleted_at: null,
      },
      entitiesDataExit.gdprReturn!.entities!['entities:custom_entity_storage'],
    )

    expect(storageResult.projected).toEqual({
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      entity_type: 'example:calendar_entity',
      entity_id: RECORD_ID,
      organization_id: ORG_ID,
      anonymized_at: null,
      created_at: '2026-11-01T08:00:00.000Z',
      updated_at: '2026-12-01T09:00:00.000Z',
      deleted_at: null,
    })
    expect(storageResult.omittedFields).toEqual(['doc', 'tenant_id'])
    expect(JSON.stringify(storageResult.projected)).not.toContain('OMIT_DYNAMIC_')

    const mapResult = projectGdprReturnRecord(
      {
        id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        entity_id: 'customers:customer_entity',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        fields_json: [{ field: 'primary_email', hashField: 'primary_email_hash' }],
        is_active: true,
        created_at: '2026-11-01T08:00:00.000Z',
        updated_at: '2026-12-01T09:00:00.000Z',
        deleted_at: null,
      },
      entitiesDataExit.gdprReturn!.entities!['entities:encryption_map'],
    )

    expect(mapResult.projected).toEqual({
      id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      entity_id: 'customers:customer_entity',
      organization_id: ORG_ID,
      is_active: true,
      created_at: '2026-11-01T08:00:00.000Z',
      updated_at: '2026-12-01T09:00:00.000Z',
      deleted_at: null,
    })
    expect(mapResult.omittedFields).toEqual(['fields_json', 'tenant_id'])
    expect(JSON.stringify(mapResult.projected)).not.toContain('primary_email_hash')
  })

  it('verifies entities owns no out-of-database storage-driver files requiring externalObjects', () => {
    expect(entitiesDataExit.gdprReturn?.externalObjects).toBeUndefined()

    const moduleRoot = path.resolve(__dirname, '..')
    const runtimeFiles = collectRuntimeSourceFiles(moduleRoot)
    expect(runtimeFiles.length).toBeGreaterThan(0)

    for (const file of runtimeFiles) {
      const src = fs.readFileSync(file, 'utf8')
      expect(src).not.toMatch(/\bStorageDriver\b|\bstorageDriverFactory\b|\bcreateScoped\b/)
      expect(src).not.toMatch(/\bwriteFile(?:Sync)?\b|\bcreateWriteStream\b/)
    }
  })
})

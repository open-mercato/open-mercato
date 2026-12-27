import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import assistedSellingDataExit from '../data-exit'
import assistedSellingPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SETTINGS_ID = '33333333-3333-4333-8333-333333333333'
const STORE_ID = '44444444-4444-4444-8444-444444444444'
const AI_AGENT_USER_ID = '55555555-5555-4555-8555-555555555555'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/
const CONVERSATION_ENTITY_IDS = [
  'assisted_selling:assisted_selling_thread',
  'assisted_selling:assisted_selling_participant',
  'assisted_selling:assisted_selling_message',
  'assisted_selling:assisted_selling_proposal',
]
const OMITTED_COLUMNS: Record<string, string[]> = {
  'assisted_selling:assisted_selling_store_settings': ['tenant_id'],
  'assisted_selling:assisted_selling_thread': ['tenant_id'],
  'assisted_selling:assisted_selling_participant': ['tenant_id'],
  'assisted_selling:assisted_selling_message': ['tenant_id', 'ai_input_flagged_at', 'ai_read_by_turn_id'],
  'assisted_selling:assisted_selling_proposal': ['tenant_id', 'request_digest', 'response_snapshot'],
}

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

function loadAssistedSellingOrmAndSnapshot() {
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
      entityId: `assisted_selling:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

function findMissingOwnedEntitySources(
  entities: ReadonlyArray<{ entityId: string }>,
  declaration: {
    exclude?: Record<string, { reason: string }>
    gdprReturn?: { entities?: Record<string, unknown> }
  },
): string[] {
  const declared = new Set(Object.keys(declaration.gdprReturn?.entities ?? {}))
  const excluded = new Set(Object.keys(declaration.exclude ?? {}))
  return entities
    .map((entry) => entry.entityId)
    .filter((entityId) => !declared.has(entityId) && !excluded.has(entityId))
}

describe('assisted_selling data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, preserves standard export parity, and keeps privacy intact', () => {
    const validated = validateDataExitDeclaration('assisted_selling', assistedSellingDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'assisted_selling', declaration: assistedSellingDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('assisted_selling')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(assistedSellingPrivacy.dataClasses.map((dataClass) => dataClass.id)).toEqual(['assisted_selling.conversations'])
    expect(assistedSellingPrivacy.dataClasses[0].tables).toEqual([
      'assisted_selling_threads',
      'assisted_selling_participants',
      'assisted_selling_messages',
      'assisted_selling_proposals',
    ])
    expect(Object.keys(assistedSellingPrivacy.exemptTables ?? {})).toEqual([
      'assisted_selling_store_settings',
    ])
  })

  it('covers 100% of assisted_selling ORM entities and snapshot tables with strict tenant+org scoping and safe columns', () => {
    const { entities, snapshotTables } = loadAssistedSellingOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(5)

    expect(findMissingOwnedEntitySources(entities, assistedSellingDataExit)).toEqual([])
    expect(findMissingOwnedEntitySources(entities, { gdprReturn: { entities: {} } }).sort()).toEqual(
      ['assisted_selling:assisted_selling_store_settings', ...CONVERSATION_ENTITY_IDS].sort(),
    )

    expect(() =>
      validateDataExitDeclaration('assisted_selling', {
        gdprReturn: { entities: { 'cart:cart': { allowFields: ['id'] } } },
      }),
    ).toThrow(/owned by another module/)
    expect(() =>
      validateDataExitDeclaration('assisted_selling', {
        gdprReturn: {
          externalObjects: [
            { id: 'attachments.files', kind: 'attachment', enumerate: async () => [] },
          ],
        },
      }),
    ).toThrow(/must be prefixed with its module id/)

    const declaredEntities = assistedSellingDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities)).toEqual([
      'assisted_selling:assisted_selling_store_settings',
      ...CONVERSATION_ENTITY_IDS,
    ])

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))
      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(entry.table.columns.tenant_id.nullable).not.toBe(true)
      expect(physicalColumns.has('organization_id')).toBe(true)
      expect(entry.table.columns.organization_id.nullable).not.toBe(true)

      const policy = declaredEntities[entry.entityId]
      expect(policy.allowNestedPaths).toBeUndefined()
      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(field).not.toBe('request_digest')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toBe('bytea')
        expect(/^jsonb?$/.test(entry.table.columns[field].type)).toBe(false)
      }

      const omitted = [...physicalColumns].filter((column) => !policy.allowFields.includes(column)).sort()
      expect(omitted).toEqual([...OMITTED_COLUMNS[entry.entityId]].sort())
    }

    const messagePolicy = declaredEntities['assisted_selling:assisted_selling_message']
    expect(messagePolicy.allowFields.filter((field) => field.startsWith('ai_'))).toEqual([])
  })

  it('projects safe assisted_selling_store_settings fields while omitting tenant_id and undeclared extras', () => {
    const policy =
      assistedSellingDataExit.gdprReturn!.entities!['assisted_selling:assisted_selling_store_settings']
    const result = projectGdprReturnRecord(
      {
        id: SETTINGS_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        store_id: STORE_ID,
        mode: 'rep',
        ai_proposals_require_rep_approval: true,
        proposal_ttl_seconds: 259200,
        max_proposal_lines: 50,
        ai_max_proposals_per_thread_per_hour: 4,
        ai_max_turns_per_thread_per_hour: 20,
        conversation_retention_days: 365,
        idle_close_days: 30,
        ai_agent_user_id: AI_AGENT_USER_ID,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
        extra_secret: 'OMIT_SECRET',
      },
      policy,
    )

    expect(result.projected).toEqual({
      id: SETTINGS_ID,
      organization_id: ORG_ID,
      store_id: STORE_ID,
      mode: 'rep',
      ai_proposals_require_rep_approval: true,
      proposal_ttl_seconds: 259200,
      max_proposal_lines: 50,
      ai_max_proposals_per_thread_per_hour: 4,
      ai_max_turns_per_thread_per_hour: 20,
      conversation_retention_days: 365,
      idle_close_days: 30,
      ai_agent_user_id: AI_AGENT_USER_ID,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(result.omittedFields).toEqual(['extra_secret', 'tenant_id'])
    expect(result.omittedNestedPaths).toEqual([])
    expect(JSON.stringify(result.projected)).not.toContain('OMIT_SECRET')
  })
})

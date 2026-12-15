import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import apiKeysDataExit from '../data-exit'
import apiKeysPrivacy from '../privacy'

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

function loadApiKeysOrmAndSnapshot() {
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
      entityId: `api_keys:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('api_keys data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, stays inert, and preserves standard Data Exit and privacy registration', () => {
    const validated = validateDataExitDeclaration('api_keys', apiKeysDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'api_keys', declaration: apiKeysDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('api_keys')

    expect(validated.strategies).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn).toBeUndefined()
    expect(Object.keys(validated.exclude ?? {})).toEqual(['api_keys:api_key'])
    expect(validated.exclude!['api_keys:api_key'].reason.length).toBeGreaterThan(10)

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    // Preserve existing privacy/erasure registration unchanged.
    expect(apiKeysPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'api_keys.session_keys',
        subjectKinds: ['auth:user'],
        handler: 'apiKeysPrivacyHandler',
        eraseMode: 'delete',
        supportedEraseModes: ['anonymize', 'hard_delete'],
        capabilities: ['export', 'erase'],
      }),
    ])
  })

  it('covers 100% of api_keys ORM entities and migration snapshot tables as credential-table policy exemptions', () => {
    const { entities, snapshotTables } = loadApiKeysOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(1)

    const [apiKeyEntity] = entities
    expect(apiKeyEntity.entityId).toBe('api_keys:api_key')
    expect(apiKeyEntity.tableName).toBe('api_keys')
    expect(apiKeysDataExit.exclude?.[apiKeyEntity.entityId]).toBeDefined()

    // Verify all credential/secret columns exist in the excluded table and none are allowlisted.
    for (const secretCol of [
      'key_hash',
      'key_prefix',
      'session_token_hash',
      'session_token',
      'session_secret_encrypted',
      'opencode_session_id',
    ]) {
      expect(apiKeyEntity.table.columns[secretCol]).toBeDefined()
    }
    expect(apiKeyEntity.table.columns.tenant_id).toBeDefined()
    expect(apiKeyEntity.table.columns.organization_id).toBeDefined()
  })
})

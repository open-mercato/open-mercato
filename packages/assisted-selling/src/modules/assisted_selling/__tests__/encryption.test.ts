import fs from 'node:fs'
import path from 'node:path'
import { defaultEncryptionMaps } from '../encryption'
import { Migration20261218133900_assisted_selling } from '../migrations/Migration20261218133900_assisted_selling'

function generatorSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/\W+/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/(?:^_+|_+$)/g, '')
    .toLowerCase()
}

function generatedEntityIds(): Set<string> {
  const source = fs.readFileSync(path.resolve(__dirname, '../data/entities.ts'), 'utf8')
  const classNames = [...source.matchAll(/@Entity\([\s\S]*?export class (\w+)/g)].map((match) => match[1])
  return new Set(classNames.map((className) => `assisted_selling:${generatorSnake(className)}`))
}

async function backfillStatements(): Promise<string[]> {
  const migration = Object.create(Migration20261218133900_assisted_selling.prototype) as Migration20261218133900_assisted_selling
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
  await migration.up()
  return statements
}

describe('assisted_selling encryption maps', () => {
  it('uses the entity ids the generator derives from the full class names', () => {
    const known = generatedEntityIds()
    expect(known.has('assisted_selling:assisted_selling_store_settings')).toBe(true)
    for (const map of defaultEncryptionMaps) {
      expect(known.has(map.entityId)).toBe(true)
    }
    expect(defaultEncryptionMaps.map((map) => map.entityId)).toEqual([
      'assisted_selling:assisted_selling_message',
      'assisted_selling:assisted_selling_participant',
      'assisted_selling:assisted_selling_proposal',
    ])
  })

  it('declares exactly the three encrypted fields', () => {
    expect(defaultEncryptionMaps.map((map) => map.fields)).toEqual([
      [{ field: 'body' }],
      [{ field: 'displayName' }],
      [{ field: 'rejectionReason' }],
    ])
  })

  it('spells every entity id and field exactly as the backfill migration does', async () => {
    const statements = await backfillStatements()
    expect(statements).toHaveLength(defaultEncryptionMaps.length)
    defaultEncryptionMaps.forEach((map, index) => {
      expect(statements[index]).toContain(`'${map.entityId}'`)
      for (const rule of map.fields) expect(statements[index]).toContain(`"field":"${rule.field}"`)
    })
  })
})

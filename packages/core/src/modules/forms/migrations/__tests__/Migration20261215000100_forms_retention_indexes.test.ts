import { readFileSync } from 'node:fs'
import path from 'node:path'
import { MetadataStorage } from '@mikro-orm/core'
import { Form, FormAccessAudit, FormSubmission } from '../../data/entities'
import { Migration20261215000000_forms_erased_at } from '../Migration20261215000000_forms_erased_at'
import {
  FORMS_RETENTION_INDEXES,
  Migration20261215000100_forms_retention_indexes,
} from '../Migration20261215000100_forms_retention_indexes'

function collectSql(
  migrationClass: { prototype: { up: () => void; down: () => void } },
  direction: 'up' | 'down',
): string[] {
  const instance = Object.create(migrationClass.prototype) as {
    up: () => void
    down: () => void
  }
  const statements: string[] = []
  Object.defineProperty(instance, 'addSql', {
    value: (sql: string) => statements.push(sql),
  })
  instance[direction]()
  return statements
}

describe('Forms retention migrations & snapshot parity', () => {
  it('adds nullable erased_at column in Migration20261215000000_forms_erased_at', () => {
    const up = collectSql(Migration20261215000000_forms_erased_at, 'up')
    const down = collectSql(Migration20261215000000_forms_erased_at, 'down')

    expect(up).toEqual([
      'alter table "forms_form_submission" add column if not exists "erased_at" timestamptz null;',
    ])
    expect(down).toEqual([
      'alter table "forms_form_submission" drop column if exists "erased_at";',
    ])
  })

  it('builds retention indexes concurrently outside a transaction and drops stubs first', () => {
    const migration = Object.create(
      Migration20261215000100_forms_retention_indexes.prototype,
    ) as Migration20261215000100_forms_retention_indexes
    expect(migration.isTransactional()).toBe(false)

    const up = collectSql(Migration20261215000100_forms_retention_indexes, 'up')
    expect(up).toEqual(
      FORMS_RETENTION_INDEXES.flatMap((index) => [
        `drop index concurrently if exists "${index.name}";`,
        index.createSql,
      ]),
    )
    for (const index of FORMS_RETENTION_INDEXES) {
      expect(index.createSql).toContain('create index concurrently ')
    }

    const down = collectSql(Migration20261215000100_forms_retention_indexes, 'down')
    expect(down).toEqual(
      [...FORMS_RETENTION_INDEXES]
        .reverse()
        .map((index) => `drop index concurrently if exists "${index.name}";`),
    )
  })

  it('matches entity decorators and the module migration snapshot', () => {
    const snapshotPath = path.resolve(__dirname, '../.snapshot-open-mercato.json')
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      tables: Array<{
        name: string
        columns: Record<string, { name: string; nullable: boolean; type: string }>
        indexes?: Array<{ keyName: string; columnNames: string[]; expression?: string }>
      }>
    }

    const submissionTable = snapshot.tables.find((table) => table.name === 'forms_form_submission')
    expect(submissionTable?.columns.erased_at).toBeDefined()
    expect(submissionTable?.columns.erased_at?.nullable).toBe(true)

    const metadataEntries = Object.values(MetadataStorage.getMetadata())
    const targetNames = new Set([Form.name, FormSubmission.name, FormAccessAudit.name])
    const entityIndexNames = new Set(
      metadataEntries
        .filter((meta) => targetNames.has(meta.className))
        .flatMap((meta) =>
          (meta.indexes ?? []).map((index) => index.name).filter((name): name is string => Boolean(name)),
        ),
    )

    const snapshotIndexByName = new Map(
      snapshot.tables.flatMap((table) =>
        (table.indexes ?? []).map((idx) => [idx.keyName, idx] as const),
      ),
    )

    for (const index of FORMS_RETENTION_INDEXES) {
      expect(entityIndexNames.has(index.name)).toBe(true)
      const snapshotEntry = snapshotIndexByName.get(index.name)
      expect(snapshotEntry).toBeDefined()
      if (index.createSql.includes(' where ')) {
        expect(snapshotEntry?.expression).toBe(
          index.createSql.replace('create index concurrently ', 'create index ').replace(/;$/, ''),
        )
      } else {
        expect(snapshotEntry?.columnNames).toEqual(['accessed_at'])
      }
    }
  })
})

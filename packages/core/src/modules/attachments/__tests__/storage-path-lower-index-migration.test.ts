import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const INDEX_NAME = 'attachments_storage_path_lower_idx'
const INDEX_DEFINITION = `create index "${INDEX_NAME}" on "attachments" (lower("storage_path"))`
const migrationsDir = join(__dirname, '..', 'migrations')

describe('attachments lower(storage_path) index migration', () => {
  const source = readFileSync(join(migrationsDir, 'Migration20270102120000_attachments.ts'), 'utf8')

  it('builds concurrently outside a transaction and drops a stale invalid stub first', () => {
    expect(source).toMatch(/isTransactional\(\): boolean \{\s*return false\s*\}/)
    const dropAt = source.indexOf(`drop index concurrently if exists "${INDEX_NAME}"`)
    const createAt = source.indexOf(`create index concurrently "${INDEX_NAME}"`)
    expect(dropAt).toBeGreaterThanOrEqual(0)
    expect(dropAt).toBeLessThan(createAt)
    expect(source).not.toContain(`create index concurrently if not exists "${INDEX_NAME}"`)
  })

  it('matches the definition on the entity and in the snapshot', () => {
    expect(source).toContain(INDEX_DEFINITION.replace('create index', 'create index concurrently'))
    expect(readFileSync(join(__dirname, '..', 'data', 'entities.ts'), 'utf8')).toContain(INDEX_DEFINITION)
    const snapshot = JSON.parse(readFileSync(join(migrationsDir, '.snapshot-open-mercato.json'), 'utf8')) as {
      tables: Array<{ name: string; indexes: Array<{ keyName: string; expression?: string }> }>
    }
    const attachments = snapshot.tables.find((table) => table.name === 'attachments')
    expect(attachments?.indexes.find((index) => index.keyName === INDEX_NAME)?.expression).toBe(INDEX_DEFINITION)
  })
})

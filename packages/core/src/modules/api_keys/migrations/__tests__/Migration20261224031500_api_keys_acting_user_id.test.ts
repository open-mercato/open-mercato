import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const migrationPath = join(__dirname, '..', 'Migration20261224031500_api_keys_acting_user_id.ts')
const snapshotPath = join(__dirname, '..', '.snapshot-open-mercato.json')

describe('Migration20261224031500_api_keys_acting_user_id', () => {
  const source = readFileSync(migrationPath, 'utf8')
  const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'))

  it('adds nullable acting_user_id uuid column in up() and drops it in down()', () => {
    expect(source).toContain('alter table "api_keys" add column if not exists "acting_user_id" uuid null;')
    expect(source).toContain('alter table "api_keys" drop column if exists "acting_user_id";')
  })

  it('records acting_user_id in the api_keys MikroORM snapshot', () => {
    const apiKeysTable = snapshot.tables.find((table: { name: string }) => table.name === 'api_keys')
    expect(apiKeysTable?.columns?.acting_user_id).toMatchObject({
      name: 'acting_user_id',
      type: 'uuid',
      nullable: true,
      mappedType: 'uuid',
    })
  })
})

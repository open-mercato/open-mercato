import { Migration20261215090000_phone_call_transcript_encryption_map } from '../Migration20261215090000_phone_call_transcript_encryption_map'

describe('Migration20261215090000_phone_call_transcript_encryption_map', () => {
  it('idempotently backfills phone_calls:phone_call_transcript_version for every active encrypted scope', async () => {
    const queries: string[] = []
    const migration = Object.create(
      Migration20261215090000_phone_call_transcript_encryption_map.prototype,
    ) as Migration20261215090000_phone_call_transcript_encryption_map
    ;(migration as unknown as { addSql: (sql: string) => void }).addSql = (sql: string) => {
      queries.push(sql)
    }

    await migration.up()

    expect(queries).toHaveLength(1)
    expect(queries[0]).toContain("'phone_calls:phone_call_transcript_version'")
    expect(queries[0]).toContain('[{"field":"segments"},{"field":"text"},{"field":"metadata"}]')
    expect(queries[0]).toContain('where not exists')
    expect(queries[0]).toContain('"is_active" = true and "deleted_at" is null')

    queries.length = 0
    await migration.down()
    expect(queries).toHaveLength(1)
    expect(queries[0]).toContain("delete from \"encryption_maps\" where \"entity_id\" = 'phone_calls:phone_call_transcript_version'")
  })
})

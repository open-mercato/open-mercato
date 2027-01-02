import { Migration20261231120000_backfill_declared_encryption_maps } from '../Migration20261231120000_backfill_declared_encryption_maps'

describe('Migration20261231120000_backfill_declared_encryption_maps', () => {
  it('idempotently emits backfill SQL for all declared encryption maps and preserves down() safety', async () => {
    const queries: string[] = []
    const migration = Object.create(
      Migration20261231120000_backfill_declared_encryption_maps.prototype,
    ) as Migration20261231120000_backfill_declared_encryption_maps
    ;(migration as unknown as { addSql: (sql: string) => void }).addSql = (sql: string) => {
      queries.push(sql)
    }

    await migration.up()

    expect(queries.length).toBeGreaterThanOrEqual(60)
    const combined = queries.join('\n')
    expect(combined).toContain("'integrations:integration_credentials'")
    expect(combined).toContain("'webhooks:webhook_entity'")
    expect(combined).toContain("'webhooks:webhook_delivery_entity'")
    expect(combined).toContain("'webhooks:webhook_ingestion_entity'")
    expect(combined).toContain("'workflows:workflow_instance'")
    expect(combined).toContain("'business_rules:business_rule'")
    for (const sql of queries) {
      expect(sql).toContain('where not exists')
      expect(sql).toContain('"is_active" = true and "deleted_at" is null')
    }

    queries.length = 0
    await migration.down()
    expect(queries).toHaveLength(0)
  })
})

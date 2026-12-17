import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'
import { defaultEncryptionMaps } from '../encryption'
import { Migration20261215213000_agent_run_review_encryption as ReviewMapMigration } from '../migrations/Migration20261215213000_agent_run_review_encryption'

it('backfills the review note rule for existing tenants and preserves edited maps on rollback', () => {
  const reviewMap = defaultEncryptionMaps.find((map) => map.entityId === 'agent_orchestrator:agent_run_review')
  expect(reviewMap?.fields).toEqual([{ field: 'note' }])
  const migration = Object.create(ReviewMapMigration.prototype) as ReviewMapMigration
  const addSql = jest.fn()
  Object.defineProperty(migration, 'addSql', { value: addSql })

  migration.up()
  expect(addSql).toHaveBeenCalledTimes(1)
  expect(addSql).toHaveBeenCalledWith(buildEncryptionMapBackfillSql(reviewMap!))

  addSql.mockClear()
  migration.down()
  expect(addSql).not.toHaveBeenCalled()
})

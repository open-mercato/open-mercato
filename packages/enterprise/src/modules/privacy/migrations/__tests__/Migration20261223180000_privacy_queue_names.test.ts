import { describe, expect, jest, test } from '@jest/globals'
import {
  PRIVACY_DISPATCH_QUEUE,
  PRIVACY_DISPATCH_SCHEDULE_ID,
  PRIVACY_RETENTION_QUEUE,
  PRIVACY_RETENTION_SCHEDULE_ID,
} from '../../lib/constants'
import {
  Migration20261223180000_privacy_queue_names,
  buildRepairPrivacyScheduleQueueNamesSql,
} from '../Migration20261223180000_privacy_queue_names'

async function collectSql(direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(
    Migration20261223180000_privacy_queue_names.prototype,
  ) as Migration20261223180000_privacy_queue_names
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: jest.fn((sql: string) => statements.push(sql)),
  })

  await migration[direction]()

  return statements
}

function normalize(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim()
}

describe('Migration20261223180000_privacy_queue_names', () => {
  test('up() emits the shared scheduled_jobs queue-name repair SQL', async () => {
    const statements = await collectSql('up')

    expect(statements).toHaveLength(1)
    expect(statements[0]).toBe(buildRepairPrivacyScheduleQueueNamesSql())
  })

  test('skips repair when scheduled_jobs table does not exist yet', () => {
    const sql = normalize(buildRepairPrivacyScheduleQueueNamesSql())

    expect(sql).toContain("if to_regclass('scheduled_jobs') is null then return; end if;")
  })

  test('updates only the two legacy colon-containing privacy schedule rows and bumps updated_at', () => {
    const sql = normalize(buildRepairPrivacyScheduleQueueNamesSql())

    expect(sql).toContain('update "scheduled_jobs"')
    expect(sql).toContain(
      `when '${PRIVACY_DISPATCH_SCHEDULE_ID}'::uuid then '${PRIVACY_DISPATCH_QUEUE}'`,
    )
    expect(sql).toContain(
      `when '${PRIVACY_RETENTION_SCHEDULE_ID}'::uuid then '${PRIVACY_RETENTION_QUEUE}'`,
    )
    expect(sql).toContain('"updated_at" = now()')
    expect(sql).toContain(
      `where ("id" = '${PRIVACY_DISPATCH_SCHEDULE_ID}'::uuid and "target_queue" = 'privacy:dispatch-request-actions')`,
    )
    expect(sql).toContain(
      `or ("id" = '${PRIVACY_RETENTION_SCHEDULE_ID}'::uuid and "target_queue" = 'privacy:retention-sweep')`,
    )
    expect(PRIVACY_DISPATCH_QUEUE).not.toContain(':')
    expect(PRIVACY_RETENTION_QUEUE).not.toContain(':')
  })

  test('is forward-only so rollback cannot reintroduce colon queue names', async () => {
    const statements = await collectSql('down')

    expect(statements).toEqual([])
  })
})

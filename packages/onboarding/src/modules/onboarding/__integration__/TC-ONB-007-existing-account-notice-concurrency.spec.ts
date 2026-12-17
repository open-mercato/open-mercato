import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import { EXISTING_ACCOUNT_NOTICE_WINDOW_MS } from '../lib/existing-account-notice'
import { Migration20261214120000_onboarding_existing_account_notices } from '../migrations/Migration20261214120000_onboarding_existing_account_notices'

export const integrationMeta = {
  description: 'Persisted onboarding existing-account notice window serializes concurrent PostgreSQL claims and migrates up/down cleanly',
  dependsOnModules: ['onboarding'],
}

const CLAIM_NOTICE_WINDOW_SQL = `
  insert into "onboarding_existing_account_notices" ("email_hash", "last_notice_sent_at", "created_at", "updated_at")
  values ($1, $2, $3, $4)
  on conflict ("email_hash") do update
  set "last_notice_sent_at" = excluded."last_notice_sent_at",
      "updated_at" = excluded."updated_at"
  where "onboarding_existing_account_notices"."last_notice_sent_at" is null
     or "onboarding_existing_account_notices"."last_notice_sent_at" <= $5
  returning "id", "last_notice_sent_at"
`

const RELEASE_NOTICE_WINDOW_SQL = `
  update "onboarding_existing_account_notices"
  set "last_notice_sent_at" = null,
      "updated_at" = $1
  where "email_hash" = $2
    and "last_notice_sent_at" = $3
`

type QueryableClient = {
  query: (statement: string, params?: unknown[]) => Promise<unknown>
}

async function runMigrationStatements(client: QueryableClient, direction: 'up' | 'down'): Promise<void> {
  const migration = Object.create(
    Migration20261214120000_onboarding_existing_account_notices.prototype,
  ) as Migration20261214120000_onboarding_existing_account_notices
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: (statement: string) => statements.push(statement),
  })
  await migration[direction]()
  for (const statement of statements) {
    await client.query(statement)
  }
}

test.describe('TC-ONB-007: Existing-account notice persistence and PostgreSQL concurrency', () => {
  test('two separate PostgreSQL connections racing on the same email_hash yield exactly one winner and release/expiry allow retry', async () => {
    const emailHash = hashForLookup(`tc-onb-007-${randomUUID()}@example.com`)

    await withClient(async (clientA) => {
      await withClient(async (clientB) => {
        try {
          const now = new Date()
          const cutoff = new Date(now.getTime() - EXISTING_ACCOUNT_NOTICE_WINDOW_MS)

          // Two concurrent connections contend for the same email_hash simultaneously.
          const [claimA, claimB] = await Promise.all([
            clientA.query<{ id: string }>(CLAIM_NOTICE_WINDOW_SQL, [emailHash, now, now, now, cutoff]),
            clientB.query<{ id: string }>(CLAIM_NOTICE_WINDOW_SQL, [emailHash, now, now, now, cutoff]),
          ])
          const winners = claimA.rows.length + claimB.rows.length
          expect(winners).toBe(1)

          // Immediate second attempt inside the 10-minute window is throttled.
          const withinWindow = new Date(now.getTime() + 60_000)
          const withinCutoff = new Date(withinWindow.getTime() - EXISTING_ACCOUNT_NOTICE_WINDOW_MS)
          const throttled = await clientA.query<{ id: string }>(
            CLAIM_NOTICE_WINDOW_SQL,
            [emailHash, withinWindow, withinWindow, withinWindow, withinCutoff],
          )
          expect(throttled.rows).toHaveLength(0)

          // Releasing the window after a simulated mail delivery failure allows an immediate retry.
          const releaseRes = await clientA.query(RELEASE_NOTICE_WINDOW_SQL, [withinWindow, emailHash, now])
          expect(releaseRes.rowCount).toBe(1)

          const retryClaim = await clientB.query<{ id: string }>(
            CLAIM_NOTICE_WINDOW_SQL,
            [emailHash, withinWindow, withinWindow, withinWindow, withinCutoff],
          )
          expect(retryClaim.rows).toHaveLength(1)

          // After the 10-minute window elapses, a fresh claim wins again.
          const afterWindow = new Date(withinWindow.getTime() + EXISTING_ACCOUNT_NOTICE_WINDOW_MS + 1000)
          const afterCutoff = new Date(afterWindow.getTime() - EXISTING_ACCOUNT_NOTICE_WINDOW_MS)
          const expiredClaim = await clientA.query<{ id: string }>(
            CLAIM_NOTICE_WINDOW_SQL,
            [emailHash, afterWindow, afterWindow, afterWindow, afterCutoff],
          )
          expect(expiredClaim.rows).toHaveLength(1)
        } finally {
          await clientA.query('DELETE FROM onboarding_existing_account_notices WHERE email_hash = $1', [emailHash]).catch(() => {})
        }
      })
    })
  })

  test('migration up() and down() cleanly create and drop onboarding_existing_account_notices in an isolated schema', async () => {
    const schema = `tc_onb_007_${randomUUID().replaceAll('-', '')}`

    await withClient(async (client) => {
      await client.query(`CREATE SCHEMA "${schema}"`)
      try {
        await client.query(`SET search_path TO "${schema}"`)
        await runMigrationStatements(client, 'up')

        const afterUp = await client.query<{ exists: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM information_schema.tables
             WHERE table_schema = $1 AND table_name = 'onboarding_existing_account_notices'
           ) AS exists`,
          [schema],
        )
        expect(afterUp.rows[0]?.exists).toBe(true)

        // Verify unique constraint on email_hash rejects duplicate inserts.
        const now = new Date()
        await client.query(
          `INSERT INTO onboarding_existing_account_notices (email_hash, last_notice_sent_at, created_at, updated_at)
           VALUES ($1, $2, $2, $2)`,
          ['v2:unique-test', now],
        )
        await expect(
          client.query(
            `INSERT INTO onboarding_existing_account_notices (email_hash, last_notice_sent_at, created_at, updated_at)
             VALUES ($1, $2, $2, $2)`,
            ['v2:unique-test', now],
          ),
        ).rejects.toMatchObject({ code: '23505' })

        await runMigrationStatements(client, 'down')
        const afterDown = await client.query<{ exists: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM information_schema.tables
             WHERE table_schema = $1 AND table_name = 'onboarding_existing_account_notices'
           ) AS exists`,
          [schema],
        )
        expect(afterDown.rows[0]?.exists).toBe(false)
      } finally {
        await client.query('SET search_path TO public').catch(() => {})
        await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
      }
    })
  })
})

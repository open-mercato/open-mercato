import { expect, test } from '@playwright/test'
import { Client } from 'pg'
import { getPgSessionConfig } from '@open-mercato/shared/lib/db/session'
import { resolveIntegrationDatabaseUrl } from '@open-mercato/core/helpers/integration/dbFixtures'

const timeZone = 'America/Los_Angeles'

async function readSessionTimeZone(env?: NodeJS.ProcessEnv): Promise<string> {
  const client = new Client({
    connectionString: resolveIntegrationDatabaseUrl(),
    ...(env ? getPgSessionConfig(env) : {}),
  })
  try {
    await client.connect()
    const result = await client.query<{ TimeZone: string }>('show TimeZone')
    return result.rows[0].TimeZone
  } finally {
    await client.end()
  }
}

test('TC-CONF-DB-TZ: PostgreSQL retains its connection default when the session zone is unset', async () => {
  expect(await readSessionTimeZone({})).toBe(await readSessionTimeZone())
})

test('TC-CONF-DB-TZ: PostgreSQL applies the configured session zone to calendar-day operations', async () => {
  const client = new Client({
    connectionString: resolveIntegrationDatabaseUrl(),
    ...getPgSessionConfig({ OM_DB_DEFAULT_TIMEZONE: timeZone }),
  })
  try {
    await client.connect()
    const session = await client.query<{ TimeZone: string }>('show TimeZone')
    expect(session.rows).toEqual([{ TimeZone: timeZone }])

    const buckets = await client.query(
      `select
        date_trunc('day', timestamptz '2026-07-01 06:59:59+00') = timestamptz '2026-06-30 07:00:00+00' as before_midnight,
        date_trunc('day', timestamptz '2026-07-01 07:00:00+00') = timestamptz '2026-07-01 07:00:00+00' as at_midnight,
        timestamptz '2026-07-01 06:59:59+00'::date = date '2026-06-30' as local_date,
        current_date = (current_timestamp at time zone $1)::date as today`,
      [timeZone],
    )
    expect(buckets.rows).toEqual([{ before_midnight: true, at_midnight: true, local_date: true, today: true }])
  } finally {
    await client.end()
  }
})

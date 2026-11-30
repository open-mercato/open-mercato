import type { Client } from 'pg'
import { randomUUID } from 'node:crypto'
import { getSslConfig } from '@open-mercato/shared/lib/db/ssl'
import { createInitTranslator } from './init-i18n'

const INITIALIZATION_NAME = 'mercato-init'

export type ExistingDatabaseDecision = 'proceed' | 'skip' | 'abort'

export function decideExistingDatabase(existingUsersCount: number, skipIfInitialized: boolean): ExistingDatabaseDecision {
  if (!Number.isFinite(existingUsersCount) || existingUsersCount <= 0) return 'proceed'
  return skipIfInitialized ? 'skip' : 'abort'
}

export async function withInitializationClient<T>(
  databaseUrl: string,
  action: (client: Client) => Promise<T>,
): Promise<T> {
  const { Client } = await import('pg')
  const client = new Client({ connectionString: databaseUrl, ssl: getSslConfig() })
  try {
    await client.connect()
    return await action(client)
  } finally {
    await client.end()
  }
}

export async function hasIncompleteInitialization(client: Client): Promise<boolean> {
  const table = await client.query<{ regclass: string | null }>(
    "SELECT to_regclass('app_initializations') AS regclass",
  )
  if (!table.rows[0]?.regclass) return false

  const result = await client.query<{ pending: boolean }>(
    'SELECT completed_at IS NULL AS pending FROM app_initializations WHERE name = $1',
    [INITIALIZATION_NAME],
  )
  return result.rows[0]?.pending === true
}

export async function startInitialization(client: Client): Promise<string> {
  const initializationId = randomUUID()
  const result = await client.query(
    'INSERT INTO app_initializations (id, name) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING',
    [initializationId, INITIALIZATION_NAME],
  )
  if (result.rowCount !== 1) {
    throw new Error(createInitTranslator(process.env)('cli.init.errors.concurrentInitialization'))
  }
  return initializationId
}

export async function cancelInitializationWithoutUsers(client: Client, initializationId: string): Promise<void> {
  await client.query(
    'DELETE FROM app_initializations WHERE id = $1 AND completed_at IS NULL AND NOT EXISTS (SELECT 1 FROM users)',
    [initializationId],
  )
}

export async function completeInitialization(client: Client, initializationId: string): Promise<void> {
  const result = await client.query(
    'UPDATE app_initializations SET completed_at = now() WHERE id = $1 AND completed_at IS NULL',
    [initializationId],
  )
  if (result.rowCount !== 1) {
    throw new Error(createInitTranslator(process.env)('cli.init.errors.initializationStateMissing'))
  }
}

export function describeDatabaseTarget(databaseUrl: string): string {
  try {
    const url = new URL(databaseUrl)
    const database = decodeURIComponent(url.pathname.replace(/^\/+/, '')) || '(default database)'
    const host = url.hostname || 'localhost'
    return `${host}${url.port ? `:${url.port}` : ''}/${database}`
  } catch {
    return 'the database from DATABASE_URL'
  }
}

export function formatSkipIfInitializedMessage(existingUsersCount: number, databaseUrl: string): string[] {
  return [
    `✅ Database already initialized (${existingUsersCount} user(s) in ${describeDatabaseTarget(databaseUrl)}) — keeping the existing data and skipping the first-run seed.`,
    '   Not the database you expected? Check DATABASE_URL in .env. To wipe it and seed from scratch: yarn mercato init --reinstall',
  ]
}

export function formatIncompleteInitializationMessage(databaseUrl: string): string {
  return createInitTranslator(process.env)('cli.init.errors.incompleteInitialization', {
    database: describeDatabaseTarget(databaseUrl),
  })
}

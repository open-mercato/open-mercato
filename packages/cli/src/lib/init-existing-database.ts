import type { Client } from 'pg'
import { randomUUID } from 'node:crypto'
import { createCliMaintenanceClient } from './db/maintenance-client'
import { createInitTranslator } from './init-i18n'

const INITIALIZATION_NAME = 'mercato-init'

export type ExistingDatabaseDecision = 'proceed' | 'skip' | 'abort'
type InitializationClient = Pick<Client, 'query'>

export function decideExistingDatabase(existingUsersCount: number, skipIfInitialized: boolean): ExistingDatabaseDecision {
  if (!Number.isFinite(existingUsersCount) || existingUsersCount <= 0) return 'proceed'
  return skipIfInitialized ? 'skip' : 'abort'
}

export async function withInitializationClient<T>(
  databaseUrl: string,
  action: (client: InitializationClient) => Promise<T>,
): Promise<T> {
  const client = await createCliMaintenanceClient(databaseUrl)
  try {
    await client.connect()
    return await action(client)
  } finally {
    await client.end()
  }
}

export async function hasIncompleteInitialization(client: InitializationClient): Promise<boolean> {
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

export type InitializationStart = { initializationId: string; clearedInterruptedAttempt: boolean }

export async function startInitialization(client: InitializationClient): Promise<InitializationStart> {
  const translate = createInitTranslator(process.env)
  const lock = await client.query<{ locked: boolean }>(
    'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
    [INITIALIZATION_NAME],
  )
  if (lock.rows[0]?.locked !== true) {
    throw new Error(translate('cli.init.errors.concurrentInitialization'))
  }
  const cleared = await client.query(
    'DELETE FROM app_initializations WHERE name = $1 AND completed_at IS NULL AND NOT EXISTS (SELECT 1 FROM users)',
    [INITIALIZATION_NAME],
  )
  const initializationId = randomUUID()
  const result = await client.query(
    'INSERT INTO app_initializations (id, name) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING',
    [initializationId, INITIALIZATION_NAME],
  )
  if (result.rowCount !== 1) {
    throw new Error(translate('cli.init.errors.concurrentInitialization'))
  }
  return { initializationId, clearedInterruptedAttempt: cleared.rowCount === 1 }
}

export type InitializationSession = {
  clearedInterruptedAttempt: boolean
  cancelWithoutUsers: () => Promise<void>
  complete: () => Promise<void>
  close: () => Promise<void>
}

export async function openInitializationSession(databaseUrl: string): Promise<InitializationSession> {
  const client = await createCliMaintenanceClient(databaseUrl, { pinned: true })
  try {
    await client.connect()
    const { initializationId, clearedInterruptedAttempt } = await startInitialization(client)
    return {
      clearedInterruptedAttempt,
      cancelWithoutUsers: () => cancelInitializationWithoutUsers(client, initializationId),
      complete: () => completeInitialization(client, initializationId),
      close: () => client.end(),
    }
  } catch (error) {
    await client.end()
    throw error
  }
}

export async function cancelInitializationWithoutUsers(client: InitializationClient, initializationId: string): Promise<void> {
  await client.query(
    'DELETE FROM app_initializations WHERE id = $1 AND completed_at IS NULL AND NOT EXISTS (SELECT 1 FROM users)',
    [initializationId],
  )
}

export async function completeInitialization(client: InitializationClient, initializationId: string): Promise<void> {
  const result = await client.query(
    'UPDATE app_initializations SET completed_at = now() WHERE id = $1 AND completed_at IS NULL',
    [initializationId],
  )
  if (result.rowCount !== 1) {
    throw new Error(createInitTranslator(process.env)('cli.init.errors.initializationStateMissing'))
  }
}

export function describeDatabaseTarget(databaseUrl: string, databaseName?: string): string {
  try {
    const url = new URL(databaseUrl)
    const database = databaseName ?? (decodeURIComponent(url.pathname.replace(/^\/+/, '')) || '(default database)')
    if (databaseName !== undefined) {
      const host = (url.protocol === 'socket:' ? decodeURI(url.pathname) : url.searchParams.get('host') || decodeURIComponent(url.hostname))
        || process.env.PGHOST || 'localhost'
      const port = Number.parseInt(url.searchParams.get('port') || url.port || process.env.PGPORT || '5432', 10)
      const endpoint = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
      return `${endpoint}:${port}/${database}`
    }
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

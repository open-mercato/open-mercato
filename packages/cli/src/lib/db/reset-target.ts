import { createInterface } from 'node:readline'
import type { Client } from 'pg'
import { describeDatabaseTarget } from '../init-existing-database'
import { createInitTranslator } from '../init-i18n'

export async function inspectDatabaseResetTarget(client: Pick<Client, 'query'>) {
  const identity = await client.query<{ database: string; schema: string | null }>(
    'SELECT current_database() AS database, current_schema() AS schema',
  )
  const { database, schema } = identity.rows[0]
  const tables = await client.query<{ tablename: string }>(
    'SELECT tablename FROM pg_tables WHERE schemaname = $1',
    [schema],
  )
  return { database, schema, tables: tables.rows.map((row) => row.tablename) }
}

export function printDatabaseResetTarget(
  databaseUrl: string,
  database: string,
  schema: string | null,
  tableCount: number,
) {
  console.log(createInitTranslator(process.env)('cli.reset.target', {
    target: JSON.stringify(describeDatabaseTarget(databaseUrl, database)),
    schema: schema === null ? '—' : JSON.stringify(schema),
    tableCount,
  }))
}

/** @deprecated Pass --yes for unattended reinstall; implicit approval earliest-removal=0.13.0, after the 0.12.x bridge release. */
function confirmLegacyUnattendedReinstall(): boolean {
  console.warn(createInitTranslator(process.env)('cli.reset.reinstallUnattendedDeprecated'))
  return true
}

export async function confirmDatabaseReinstall(database: string, yes: boolean): Promise<boolean> {
  if (yes) return true

  const translate = createInitTranslator(process.env)
  if (!process.stdin.isTTY) {
    return confirmLegacyUnattendedReinstall()
  }

  const terminal = createInterface({ input: process.stdin, output: process.stderr })
  const confirmed = await new Promise<boolean>((resolve) => {
    terminal.once('close', () => resolve(false))
    terminal.once('SIGINT', () => terminal.close())
    terminal.question(translate('cli.reset.reinstallPrompt', { database: JSON.stringify(database) }), (answer) => {
      resolve(answer === database)
    })
  })
  terminal.close()
  if (!confirmed) console.error(translate('cli.reset.reinstallCancelled'))
  return confirmed
}

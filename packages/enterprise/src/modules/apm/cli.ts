import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { isApmModuleFlagEnabled, loadApmConfig } from './lib/config'
import { getSanitizedApmErrorDetail } from './lib/redact'
import { createPostgresApmStorage } from './lib/storage/postgres'

export type RunApmMigrateOptions = {
  env?: NodeJS.ProcessEnv
  stdout?: (text: string) => void
  stderr?: (text: string) => void
}

export async function runApmMigrateCommand(options: RunApmMigrateOptions = {}): Promise<{
  appliedVersions: string[]
}> {
  const env = options.env ?? process.env
  const stdout = options.stdout ?? ((text: string) => process.stdout.write(text))
  const stderr = options.stderr ?? ((text: string) => process.stderr.write(text))

  if (!isApmModuleFlagEnabled(env)) {
    const errorText = '[internal] Enterprise APM module is disabled (requires OM_ENABLE_ENTERPRISE_MODULES=true and OM_ENABLE_ENTERPRISE_MODULES_APM=true).'
    stderr(`${errorText}\n`)
    throw new Error(errorText)
  }

  const config = loadApmConfig(env)
  if (!config.databaseUrl) {
    const errorText = '[internal] OM_APM_DATABASE_URL is required to run APM migrations.'
    stderr(`${errorText}\n`)
    throw new Error(errorText)
  }

  const storage = createPostgresApmStorage({ config, env, requireMigration: true })
  try {
    // Enforce Guard L1 hard block and Guard L2 production policy BEFORE acquiring
    // bounded lock_timeout pg_advisory_lock or executing any DDL.
    await storage.verifyIsolation({ deferOnUnavailable: false })
    const result = await storage.migrate({ mode: 'blocking', lockTimeoutMs: 10_000 })
    if (result.appliedVersions.length === 0) {
      stdout('APM schema is up to date (0 migrations applied).\n')
    } else {
      stdout(`Applied APM migrations: ${result.appliedVersions.join(', ')}\n`)
    }
    return result
  } catch (error) {
    const detail = getSanitizedApmErrorDetail(error, 'APM migration failed')
    stderr(`${detail}\n`)
    throw new Error(detail)
  } finally {
    await storage.close()
  }
}

const cli: ModuleCli[] = [
  {
    command: 'migrate',
    async run() {
      await runApmMigrateCommand()
    },
  },
]

export default cli

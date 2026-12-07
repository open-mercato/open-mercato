import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { parseEnv } from 'node:util'

// Mirrors scripts/fresh-install-encryption-key.mjs for `mercato init` (D31, D40); the parity test
// in scripts/__tests__/fresh-install-encryption-key.test.mjs runs both against the same cases.

export const FRESH_INSTALL_KEY_NAME = 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY'
const KEY_NAMES = [FRESH_INSTALL_KEY_NAME, 'TENANT_DATA_ENCRYPTION_KEY'] as const
const TRUE_VALUES = new Set(['1', 'true', 'yes', 'y', 'on', 'enable', 'enabled'])
const FALSE_VALUES = new Set(['0', 'false', 'no', 'n', 'off', 'disable', 'disabled'])

export type FreshInstallKeyFillReason =
  | 'fresh-install'
  | 'no-env-file'
  | 'key-configured'
  | 'encryption-disabled'
  | 'production'
  | 'vault'
  | 'kms-driver'
  | 'derived-fallback'
  | 'no-key-line'
  | 'database-has-tenant'
  | 'database-unknown'
  | 'error'

export type FreshInstallKeyFillDecision = { fill: boolean; reason: FreshInstallKeyFillReason }
export type TenantPresence = 'empty' | 'has-tenant' | 'unknown'
export type FreshInstallKeyFillResult =
  | { status: 'filled'; key: string }
  | { status: 'skipped'; reason: FreshInstallKeyFillReason }

type EnvRecord = Record<string, string | undefined>

type TenantPresenceClient = {
  connect(): Promise<unknown>
  query(sql: string): Promise<{ rows?: Array<Record<string, unknown>> }>
  end(): Promise<unknown>
}

function normalizeValue(value: string | undefined): string {
  return (value ?? '').trim().replace(/^['"]|['"]$/g, '').trim()
}

function parseBoolean(value: string | undefined): boolean | null {
  const normalized = (value ?? '').trim().toLowerCase()
  if (TRUE_VALUES.has(normalized)) return true
  if (FALSE_VALUES.has(normalized)) return false
  return null
}

function keyLinePattern(): RegExp {
  return new RegExp(`^((?:export[ \\t]+)?${FRESH_INSTALL_KEY_NAME}=)[ \\t]*(\\r?)$`, 'm')
}

function hasSingleKeyAssignment(content: string): boolean {
  const assignments = content.match(new RegExp(`^[ \\t]*(?:export[ \\t]+)?${FRESH_INSTALL_KEY_NAME}[ \\t]*=`, 'gm'))
  return assignments !== null && assignments.length === 1
}

function readEnvFile(envPath: string): string | null {
  try {
    return fs.readFileSync(envPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export function evaluateFreshInstallKeyFill(options: { envPath: string | null; env?: EnvRecord }): FreshInstallKeyFillDecision {
  const env = options.env ?? process.env
  if (!options.envPath) return { fill: false, reason: 'no-env-file' }
  return evaluateKeyFillContent(readEnvFile(options.envPath), env)
}

function evaluateKeyFillContent(content: string | null, env: EnvRecord): FreshInstallKeyFillDecision {
  if (content === null) return { fill: false, reason: 'no-env-file' }
  const fileSettings = parseEnv(content) as EnvRecord
  const configured = KEY_NAMES.some((key) => normalizeValue(env[key]) || normalizeValue(fileSettings[key]))
  if (configured) return { fill: false, reason: 'key-configured' }
  const setting = (key: string): string | undefined => (env[key] !== undefined ? env[key] : fileSettings[key])
  const encryption = normalizeValue(setting('TENANT_DATA_ENCRYPTION'))
  if (encryption && parseBoolean(encryption) === false) return { fill: false, reason: 'encryption-disabled' }
  if (normalizeValue(setting('NODE_ENV')) === 'production') return { fill: false, reason: 'production' }
  if (normalizeValue(setting('VAULT_ADDR'))) return { fill: false, reason: 'vault' }
  if (setting('OM_KMS_DRIVER') !== undefined) return { fill: false, reason: 'kms-driver' }
  if (parseBoolean(setting('ALLOW_DERIVED_KMS_FALLBACK')) === true) return { fill: false, reason: 'derived-fallback' }
  if (!hasSingleKeyAssignment(content) || !keyLinePattern().test(content)) return { fill: false, reason: 'no-key-line' }
  return { fill: true, reason: 'fresh-install' }
}

export async function inspectTenantPresence(options: {
  databaseUrl?: string
  createClient?: (databaseUrl: string) => TenantPresenceClient
}): Promise<TenantPresence> {
  const databaseUrl = normalizeValue(options.databaseUrl)
  if (!databaseUrl) return 'unknown'
  let client: TenantPresenceClient | undefined
  try {
    if (options.createClient) {
      client = options.createClient(databaseUrl)
    } else {
      const { Client } = await import('pg')
      const { getPgSessionConfig } = await import('@open-mercato/shared/lib/db/session')
      client = new Client({ connectionString: databaseUrl, ...getPgSessionConfig(), connectionTimeoutMillis: 5000, query_timeout: 15_000 })
    }
    await client.connect()
    const table = await client.query(`SELECT to_regclass('tenants') AS regclass`)
    if (!table.rows?.[0]?.regclass) return 'empty'
    const rows = await client.query('SELECT 1 FROM tenants LIMIT 1')
    return (rows.rows?.length ?? 0) > 0 ? 'has-tenant' : 'empty'
  } catch (error) {
    return (error as { code?: string } | null)?.code === '3D000' ? 'empty' : 'unknown'
  } finally {
    try { await client?.end() } catch {}
  }
}

export function formatFreshInstallKeyNotice(envPath: string): string[] {
  return [
    '',
    `🔑 ${FRESH_INSTALL_KEY_NAME} was empty, so a unique tenant encryption key was generated into:`,
    `   ${envPath}`,
    '   Keep this key — data encrypted with it is unreadable without it.',
    '',
  ]
}

export async function fillFreshInstallEncryptionKey(options: {
  envPath: string | null
  env?: EnvRecord
  databaseUrl?: string
  reinstall?: boolean
  inspectDatabase?: (input: { databaseUrl?: string }) => Promise<TenantPresence>
  randomSource?: (size: number) => Buffer
  log?: (line: string) => void
}): Promise<FreshInstallKeyFillResult> {
  const log = options.log ?? ((line: string) => console.log(line))
  try {
    return await fillKeyLine(options, log)
  } catch (error) {
    log(`❗ Could not fill ${FRESH_INSTALL_KEY_NAME} in ${options.envPath}: ${error instanceof Error ? error.message : String(error)}`)
    return { status: 'skipped', reason: 'error' }
  }
}

async function fillKeyLine(
  options: Parameters<typeof fillFreshInstallEncryptionKey>[0],
  log: (line: string) => void,
): Promise<FreshInstallKeyFillResult> {
  const env = options.env ?? process.env
  const envPath = options.envPath
  let content = envPath ? readEnvFile(envPath) : null
  const decision = evaluateKeyFillContent(content, env)
  if (!decision.fill || !envPath || content === null) return { status: 'skipped', reason: decision.reason }
  if (!options.reinstall) {
    const inspectedUrl = options.databaseUrl ?? env.DATABASE_URL ?? parseEnv(content).DATABASE_URL
    const inspect = options.inspectDatabase ?? inspectTenantPresence
    const presence = await inspect({ databaseUrl: inspectedUrl })
    if (presence === 'has-tenant') return { status: 'skipped', reason: 'database-has-tenant' }
    if (presence !== 'empty') return { status: 'skipped', reason: 'database-unknown' }
    content = readEnvFile(envPath)
    const currentDecision = evaluateKeyFillContent(content, env)
    if (!currentDecision.fill || content === null) return { status: 'skipped', reason: currentDecision.reason }
    if ((options.databaseUrl ?? env.DATABASE_URL ?? parseEnv(content).DATABASE_URL) !== inspectedUrl) {
      return { status: 'skipped', reason: 'database-unknown' }
    }
  }
  const key = (options.randomSource ?? randomBytes)(32).toString('hex')
  const next = content.replace(keyLinePattern(), (_match, prefix: string, lineEnd: string) => `${prefix}${key}${lineEnd}`)
  if (next === content) return { status: 'skipped', reason: 'no-key-line' }
  fs.writeFileSync(envPath, next)
  env[FRESH_INSTALL_KEY_NAME] = key
  for (const line of formatFreshInstallKeyNotice(envPath)) log(line)
  return { status: 'filled', key }
}

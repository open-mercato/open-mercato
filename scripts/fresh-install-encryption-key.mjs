import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { parseEnv } from 'node:util'

// Fresh-install tenant encryption key fill (spec 2026-11-25 tenant-encryption-kms-unavailable,
// D31/D33/D39/D40). A .env copied from .env.example ships an empty
// TENANT_DATA_ENCRYPTION_FALLBACK_KEY. On a truly fresh, non-production install with no Vault,
// no KMS driver and a database that holds no tenant, the key line is filled in place with a
// generated key and the key is set in this process, so every child process inherits it. No other
// line of the file changes and nothing is appended. Byte-identical copies:
// packages/create-app/template/scripts/fresh-install-encryption-key.mjs and
// packages/starter/src/fresh-install-encryption-key.mjs; packages/cli/src/lib/fresh-install-encryption-key.ts
// mirrors it for `mercato init`.

export const FRESH_INSTALL_KEY_NAME = 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY'
const KEY_NAMES = [FRESH_INSTALL_KEY_NAME, 'TENANT_DATA_ENCRYPTION_KEY']
const TRUE_VALUES = new Set(['1', 'true', 'yes', 'y', 'on', 'enable', 'enabled'])
const FALSE_VALUES = new Set(['0', 'false', 'no', 'n', 'off', 'disable', 'disabled'])

function normalizeValue(value) {
  return (value ?? '').trim().replace(/^['"]|['"]$/g, '').trim()
}

function parseBoolean(value) {
  const normalized = (value ?? '').trim().toLowerCase()
  if (TRUE_VALUES.has(normalized)) return true
  if (FALSE_VALUES.has(normalized)) return false
  return null
}

function keyLinePattern() {
  return new RegExp(`^((?:export[ \\t]+)?${FRESH_INSTALL_KEY_NAME}=)[ \\t]*(\\r?)$`, 'm')
}

function hasSingleKeyAssignment(content) {
  const assignments = content.match(new RegExp(`^[ \\t]*(?:export[ \\t]+)?${FRESH_INSTALL_KEY_NAME}[ \\t]*=`, 'gm'))
  return assignments !== null && assignments.length === 1
}

function readFileSettings(envPath) {
  try { return { content: fs.readFileSync(envPath, 'utf8') } }
  catch (error) { if (error.code === 'ENOENT') return { content: null }; throw error }
}

// The environment conditions of D31: the empty-database condition is checked separately so the
// reinstall path (D40), which drops every table, can skip it.
export function evaluateFreshInstallKeyFill({ envPath, env = process.env }) {
  if (!envPath) return { fill: false, reason: 'no-env-file' }
  return evaluateKeyFillContent(readFileSettings(envPath).content, env)
}

function evaluateKeyFillContent(content, env) {
  if (content === null) return { fill: false, reason: 'no-env-file' }
  const fileSettings = parseEnv(content)
  const configured = KEY_NAMES.some((key) => normalizeValue(env[key]) || normalizeValue(fileSettings[key]))
  if (configured) return { fill: false, reason: 'key-configured' }
  const setting = (key) => (env[key] !== undefined ? env[key] : fileSettings[key])
  const encryption = normalizeValue(setting('TENANT_DATA_ENCRYPTION'))
  if (encryption && parseBoolean(encryption) === false) return { fill: false, reason: 'encryption-disabled' }
  if (normalizeValue(setting('NODE_ENV')) === 'production') return { fill: false, reason: 'production' }
  if (normalizeValue(setting('VAULT_ADDR'))) return { fill: false, reason: 'vault' }
  if (setting('OM_KMS_DRIVER') !== undefined) return { fill: false, reason: 'kms-driver' }
  if (parseBoolean(setting('ALLOW_DERIVED_KMS_FALLBACK')) === true) return { fill: false, reason: 'derived-fallback' }
  if (!hasSingleKeyAssignment(content) || !keyLinePattern().test(content)) return { fill: false, reason: 'no-key-line' }
  return { fill: true, reason: 'fresh-install' }
}

function loadPg(projectDir) {
  const require = createRequire(path.join(projectDir ?? process.cwd(), 'package.json'))
  try { return require('pg') }
  catch { return createRequire(require.resolve('@open-mercato/cli'))('pg') }
}

// 'empty' when the database has no tenants table or no tenant row (a database that does not
// exist yet is empty too), 'has-tenant' otherwise, 'unknown' when it cannot be checked.
export async function inspectTenantPresence({ databaseUrl, projectDir, createClient } = {}) {
  if (!normalizeValue(databaseUrl)) return 'unknown'
  let client
  try {
    client = createClient
      ? createClient(databaseUrl)
      : new (loadPg(projectDir).Client)({ connectionString: databaseUrl, connectionTimeoutMillis: 5000, query_timeout: 15_000 })
    await client.connect()
    const table = await client.query(`SELECT to_regclass('tenants') AS regclass`)
    if (!table.rows?.[0]?.regclass) return 'empty'
    const rows = await client.query('SELECT 1 FROM tenants LIMIT 1')
    return (rows.rows?.length ?? 0) > 0 ? 'has-tenant' : 'empty'
  } catch (error) {
    return error?.code === '3D000' ? 'empty' : 'unknown'
  } finally {
    try { await client?.end() } catch {}
  }
}

export function formatFreshInstallKeyNotice(envPath) {
  return [
    '',
    `🔑 ${FRESH_INSTALL_KEY_NAME} was empty, so a unique tenant encryption key was generated into:`,
    `   ${envPath}`,
    '   Keep this key — data encrypted with it is unreadable without it.',
    '',
  ]
}

// Returns { status: 'filled', key } after writing the key, or { status: 'skipped', reason }.
// `reinstall: true` skips the empty-database condition (D40). `env` receives the key.
export async function fillFreshInstallEncryptionKey({
  envPath,
  env = process.env,
  databaseUrl,
  projectDir,
  reinstall = false,
  inspectDatabase = inspectTenantPresence,
  randomSource = randomBytes,
  log = (line) => console.log(line),
} = {}) {
  try {
    return await fillKeyLine({ envPath, env, databaseUrl, projectDir, reinstall, inspectDatabase, randomSource, log })
  } catch (error) {
    log(`❗ Could not fill ${FRESH_INSTALL_KEY_NAME} in ${envPath}: ${error instanceof Error ? error.message : String(error)}`)
    return { status: 'skipped', reason: 'error' }
  }
}

async function fillKeyLine({ envPath, env, databaseUrl, projectDir, reinstall, inspectDatabase, randomSource, log }) {
  let content = envPath ? readFileSettings(envPath).content : null
  const decision = evaluateKeyFillContent(content, env)
  if (!decision.fill) return { status: 'skipped', reason: decision.reason }
  if (!reinstall) {
    const inspectedUrl = databaseUrl ?? env.DATABASE_URL ?? parseEnv(content).DATABASE_URL
    const presence = await inspectDatabase({ databaseUrl: inspectedUrl, projectDir })
    if (presence === 'has-tenant') return { status: 'skipped', reason: 'database-has-tenant' }
    if (presence !== 'empty') return { status: 'skipped', reason: 'database-unknown' }
    content = readFileSettings(envPath).content
    const currentDecision = evaluateKeyFillContent(content, env)
    if (!currentDecision.fill) return { status: 'skipped', reason: currentDecision.reason }
    if ((databaseUrl ?? env.DATABASE_URL ?? parseEnv(content).DATABASE_URL) !== inspectedUrl) {
      return { status: 'skipped', reason: 'database-unknown' }
    }
  }
  const key = randomSource(32).toString('hex')
  const next = content.replace(keyLinePattern(), (_match, prefix, lineEnd) => `${prefix}${key}${lineEnd}`)
  if (next === content) return { status: 'skipped', reason: 'no-key-line' }
  fs.writeFileSync(envPath, next)
  env[FRESH_INSTALL_KEY_NAME] = key
  for (const line of formatFreshInstallKeyNotice(envPath)) log(line)
  return { status: 'filled', key }
}

export function adoptFilledEncryptionKey({ envPath, env = process.env, targets = [] } = {}) {
  if (normalizeValue(env[FRESH_INSTALL_KEY_NAME])) return { status: 'kept' }
  let content
  try { content = readFileSettings(envPath).content }
  catch { return { status: 'unreadable' } }
  const fileKey = content === null ? '' : normalizeValue(parseEnv(content)[FRESH_INSTALL_KEY_NAME])
  if (!fileKey) return { status: 'absent' }
  for (const target of [env, ...targets]) {
    if (target && !normalizeValue(target[FRESH_INSTALL_KEY_NAME])) target[FRESH_INSTALL_KEY_NAME] = fileKey
  }
  return { status: 'adopted' }
}

import type { FreshInstallKeyFillResult } from './fresh-install-encryption-key'

// `mercato init` key preflight (spec 2026-11-25 tenant-encryption-kms-unavailable, Phase 2 Step 10).
// Runs after the .env bootstrap and the fresh-install key fill, before anything is dropped or
// migrated. Exit 78 (EX_CONFIG) matches the setup encryption preflights.

export const INIT_ENCRYPTION_EXIT_CODE = 78

export type InitVaultPreflightCheck = 'health' | 'sealed' | 'token' | 'capabilities'

export type InitVaultPreflightResult =
  | { ok: true }
  | { ok: false; code: string; check: InitVaultPreflightCheck; status?: number; missingCapabilities?: string[] }

export type InitVaultClient = {
  isConfigured(): boolean
  preflight(): Promise<InitVaultPreflightResult>
}

export type InitEncryptionPolicy = 'reject' | 'plaintext'

export type InitEncryptionPreflightResult =
  | { status: 'ok'; lines: string[] }
  | { status: 'warn'; lines: string[] }
  | { status: 'abort'; exitCode: typeof INIT_ENCRYPTION_EXIT_CODE; lines: string[] }

type EnvRecord = Record<string, string | undefined>

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'y', 'on', 'enable', 'enabled'])
const FALSE_VALUES = new Set(['0', 'false', 'no', 'n', 'off', 'disable', 'disabled'])

function normalizeValue(value: string | undefined): string {
  return (value ?? '').trim().replace(/^['"]|['"]$/g, '').trim()
}

function parseBoolean(value: string | undefined): boolean | null {
  const normalized = (value ?? '').trim().toLowerCase()
  if (TRUE_VALUES.has(normalized)) return true
  if (FALSE_VALUES.has(normalized)) return false
  return null
}

function isEncryptionEnabled(env: EnvRecord): boolean {
  const raw = normalizeValue(env.TENANT_DATA_ENCRYPTION)
  if (!raw) return true
  return parseBoolean(raw) ?? true
}

function isSearchEnabled(env: EnvRecord): boolean {
  const raw = normalizeValue(env.OM_SEARCH_ENABLED)
  if (!raw) return true
  return parseBoolean(raw) ?? true
}

function hasEnvKeySource(env: EnvRecord): boolean {
  if (normalizeValue(env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY) || normalizeValue(env.TENANT_DATA_ENCRYPTION_KEY)) return true
  return env.NODE_ENV !== 'production' && parseBoolean(env.ALLOW_DERIVED_KMS_FALLBACK) === true
}

function hasSearchTokenKeySource(env: EnvRecord): boolean {
  if (
    normalizeValue(env.OM_SEARCH_TOKEN_INSTANCE_KEY)
    || normalizeValue(env.LOOKUP_HASH_PEPPER)
  ) {
    return true
  }
  return hasEnvKeySource(env)
}

function describeVaultFailure(result: Exclude<InitVaultPreflightResult, { ok: true }>, env: EnvRecord): { problem: string; remedy: string } {
  const tokenFile = Boolean(normalizeValue(env.VAULT_TOKEN_FILE))
  const tokenSource = tokenFile ? 'VAULT_TOKEN_FILE' : 'VAULT_TOKEN'
  const mountPath = normalizeValue(env.VAULT_KV_PATH) || 'secret/data'
  if (result.code === 'unavailable' && (result.check === 'token' || result.check === 'capabilities')) {
    const endpoint = result.check === 'token' ? 'auth/token/lookup-self' : 'sys/capabilities-self'
    return {
      problem: `Vault did not answer the ${result.check} check (${endpoint}${result.status ? `, HTTP ${result.status}` : ', no response in time'}).`,
      remedy: tokenFile
        ? 'Check that VAULT_TOKEN_FILE is readable and contains a valid token, and that Vault is reachable, then run init again.'
        : 'Check that Vault is up and reachable at VAULT_ADDR and not overloaded, then run init again.',
    }
  }
  switch (result.check) {
    case 'health':
      return {
        problem: 'Vault is not reachable (sys/health failed).',
        remedy: 'Start Vault or fix VAULT_ADDR, then run init again.',
      }
    case 'sealed':
      return {
        problem: 'Vault is sealed or not initialised (sys/health).',
        remedy: 'Unseal Vault (vault operator unseal), then run init again.',
      }
    case 'token':
      return {
        problem: `Vault rejected ${tokenFile ? 'the token from VAULT_TOKEN_FILE' : 'VAULT_TOKEN'} (auth/token/lookup-self${result.status ? `, HTTP ${result.status}` : ''}).`,
        remedy: tokenFile
          ? 'Put a valid, unexpired token in VAULT_TOKEN_FILE, then run init again.'
          : 'Set a valid, unexpired VAULT_TOKEN, then run init again.',
      }
    case 'capabilities': {
      const missing = result.missingCapabilities?.length ? result.missingCapabilities.join(', ') : 'read, create'
      return {
        problem: `${tokenSource} may not manage tenant keys (sys/capabilities-self; missing: ${missing}).`,
        remedy: `Grant the token's policy "read" and "create" on ${mountPath}/tenant_key_*, then run init again.`,
      }
    }
  }
}

function describeMissingKeyRemedy(fill: FreshInstallKeyFillResult | null | undefined, envPath: string | null): string[] {
  const reason = fill && fill.status === 'skipped' ? fill.reason : null
  const target = envPath ?? '.env'
  if (reason === 'production') {
    return ['Set TENANT_DATA_ENCRYPTION_FALLBACK_KEY (or VAULT_ADDR with VAULT_TOKEN or VAULT_TOKEN_FILE) explicitly; init never generates a key in production.']
  }
  if (reason === 'database-has-tenant') {
    return [
      'The database already holds a tenant, so no key was generated: a new key would change the lookup hashes of existing rows.',
      'Set the key this data was written with, or set a new TENANT_DATA_ENCRYPTION_FALLBACK_KEY and run `yarn mercato init --reinstall` (drops all data).',
    ]
  }
  if (reason === 'no-key-line') {
    return [`Add an unquoted empty TENANT_DATA_ENCRYPTION_FALLBACK_KEY= line to ${target} (init fills such a line on a fresh install; a quoted \`""\` value is not filled), or set the key yourself (for example \`openssl rand -hex 32\`).`]
  }
  return [`Set TENANT_DATA_ENCRYPTION_FALLBACK_KEY in ${target} (for example \`openssl rand -hex 32\`) or configure VAULT_ADDR with VAULT_TOKEN or VAULT_TOKEN_FILE.`]
}

function decide(
  policy: InitEncryptionPolicy,
  problem: string,
  remedy: string[],
  env: EnvRecord,
): InitEncryptionPreflightResult {
  if (policy === 'plaintext' && !isSearchEnabled(env)) {
    return {
      status: 'warn',
      lines: [
        `⚠️  Tenant encryption key check failed: ${problem}`,
        ...remedy.map((line) => `   ${line}`),
        '   OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext: continuing; encrypted fields are stored in plaintext while no key is available.',
      ],
    }
  }
  const policyNote = policy === 'plaintext'
    ? '   Nothing was changed. Keyed search token hashing cannot fall back to plaintext (configure a key source or set OM_SEARCH_ENABLED=false).'
    : '   Nothing was changed. (OM_ENCRYPTION_UNAVAILABLE_POLICY=reject)'
  return {
    status: 'abort',
    exitCode: INIT_ENCRYPTION_EXIT_CODE,
    lines: [
      `❌ Initialization aborted: ${problem}`,
      ...remedy.map((line) => `   ${line}`),
      policyNote,
    ],
  }
}

export async function runInitEncryptionPreflight(options: {
  env?: EnvRecord
  policy: InitEncryptionPolicy
  envPath?: string | null
  fill?: FreshInstallKeyFillResult | null
  prepareDriver: () => Promise<void>
  createVaultClient: () => InitVaultClient
}): Promise<InitEncryptionPreflightResult> {
  const env = options.env ?? process.env
  if (env.OM_KMS_DRIVER !== undefined) {
    try {
      await options.prepareDriver()
      return { status: 'ok', lines: [`🔐 KMS driver ${normalizeValue(env.OM_KMS_DRIVER)} is ready.`] }
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      return {
        status: 'abort',
        exitCode: INIT_ENCRYPTION_EXIT_CODE,
        lines: [
          `❌ Initialization aborted: the selected KMS driver (OM_KMS_DRIVER=${normalizeValue(env.OM_KMS_DRIVER)}) did not start${typeof code === 'string' ? ` (${code})` : ''}.`,
          '   Fix the driver settings or make its key service reachable, then run init again.',
          '   Nothing was changed. OM_ENCRYPTION_UNAVAILABLE_POLICY does not apply to a selected driver.',
        ],
      }
    }
  }
  if (!isEncryptionEnabled(env)) {
    if (isSearchEnabled(env) && !hasSearchTokenKeySource(env)) {
      return {
        status: 'abort',
        exitCode: INIT_ENCRYPTION_EXIT_CODE,
        lines: [
          '❌ Initialization aborted: OM_SEARCH_ENABLED is enabled but no search-token key source is configured.',
          '   Set OM_SEARCH_TOKEN_INSTANCE_KEY or LOOKUP_HASH_PEPPER (or disable search with OM_SEARCH_ENABLED=false), then run init again.',
          '   Nothing was changed.',
        ],
      }
    }
    return { status: 'ok', lines: [] }
  }
  if (normalizeValue(env.VAULT_ADDR)) {
    const client = options.createVaultClient()
    if (!client.isConfigured()) {
      return decide(options.policy, 'VAULT_ADDR is set but VAULT_TOKEN is missing.', ['Set VAULT_TOKEN or VAULT_TOKEN_FILE, then run init again.'], env)
    }
    const result = await client.preflight()
    if (result.ok) return { status: 'ok', lines: ['🔐 Vault preflight passed (health, token, tenant-key capabilities).'] }
    const { problem, remedy } = describeVaultFailure(result, env)
    return decide(options.policy, problem, [remedy], env)
  }
  if (hasEnvKeySource(env)) return { status: 'ok', lines: [] }
  return decide(options.policy, 'no tenant encryption key is configured.', describeMissingKeyRemedy(options.fill, options.envPath ?? null), env)
}

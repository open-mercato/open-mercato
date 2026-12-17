import fs from 'node:fs'
import path from 'node:path'
import { parseEnv } from 'node:util'

import { addEnvValue, readEnvValue, replaceEnvLine, uncommentEnvLine, writeEnvFileText } from './env-file.mjs'
import { secretFingerprint, secretHex } from './secrets.mjs'
import { replaceValues } from './service-modes.mjs'

export function openCodeProbeOptions(repoRoot, env = process.env) {
  let password = env.OPENCODE_PASSWORD
  if (password === undefined) {
    const rootEnv = path.join(repoRoot, '.env')
    if (fs.existsSync(rootEnv)) password = parseEnv(fs.readFileSync(rootEnv, 'utf8')).OPENCODE_PASSWORD
  }
  if (!password?.trim()) return {}
  return {
    headers: { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` },
    redirect: 'error',
  }
}

function writeOpenCodePassword(file, text, password) {
  const content = replaceValues(text, { OPENCODE_PASSWORD: password })
  if (fs.existsSync(file)) fs.chmodSync(file, 0o600)
  fs.writeFileSync(file, content, { mode: 0o600 })
}

export function ensureOpenCodePassword(repoRoot, env = process.env) {
  if (env.OPENCODE_PASSWORD?.trim()) return false

  const rootEnv = path.join(repoRoot, '.env')
  const appEnv = path.join(repoRoot, 'apps', 'mercato', '.env')
  const rootText = fs.existsSync(rootEnv) ? fs.readFileSync(rootEnv, 'utf8') : ''
  const appText = fs.existsSync(appEnv) ? fs.readFileSync(appEnv, 'utf8') : null
  const rootPassword = parseEnv(rootText).OPENCODE_PASSWORD
  const appPassword = parseEnv(appText ?? '').OPENCODE_PASSWORD
  if (rootPassword?.trim() && appPassword?.trim() && rootPassword !== appPassword) {
    throw new Error('OPENCODE_PASSWORD differs between .env and apps/mercato/.env. Set the same value in both files before starting OpenCode.')
  }
  const password = [rootPassword, appPassword].find((value) => value?.trim()) ?? secretHex()
  const rootNeedsPassword = !rootPassword?.trim()
  if (rootNeedsPassword) {
    writeOpenCodePassword(rootEnv, rootText, password)
  }
  if (appText !== null && !appPassword?.trim()) {
    writeOpenCodePassword(appEnv, appText, password)
  }
  return rootNeedsPassword
}

// Node port of the Windows launcher's Initialize-EnvFiles: fill-missing-only,
// machine-local secrets are generated once and never overwritten on re-runs.
// Postgres and superadmin credentials deliberately stay on the documented dev
// defaults (postgres/postgres, superadmin@acme.com/secret): the data volume
// outlives .env, so generated credentials drift from the volume on every
// re-clone or env regeneration, and the documented login stops working.

export function ensureEnvFiles(repoRoot, { log = console.log, warn = console.warn, extraDefaults = {}, env = process.env } = {}) {
  const rootEnv = path.join(repoRoot, '.env')
  const appEnvExample = path.join(repoRoot, 'apps', 'mercato', '.env.example')
  const appEnv = path.join(repoRoot, 'apps', 'mercato', '.env')
  const encryptionSettings = ['OM_KMS_DRIVER', 'OM_KMS_DRIVER_STARTUP_TIMEOUT_MS', 'OM_KMS_DRIVER_PROBE_TIMEOUT_MS', 'OM_KMS_DRIVER_PROBE_CACHE_MS', 'TENANT_DATA_ENCRYPTION', 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY', 'TENANT_DATA_ENCRYPTION_KEY', 'VAULT_ADDR', 'VAULT_TOKEN', 'VAULT_TOKEN_FILE', 'VAULT_KV_PATH', 'VAULT_REQUEST_TIMEOUT_MS', 'VAULT_RECOVERY_COOLDOWN_MS', 'VAULT_DEK_CACHE_TTL_MS', 'FORMS_ENCRYPTION_MASTER_KEY', 'FORMS_ENCRYPTION_KMS_KEY_ID', 'OM_SEARCH_TOKEN_INSTANCE_KEY', 'OM_SEARCH_TOKEN_OLD_INSTANCE_KEY', 'LOOKUP_HASH_PEPPER', 'OM_SEARCH_ENABLED']
  const rootSettings = () => fs.existsSync(rootEnv) ? parseEnv(fs.readFileSync(rootEnv, 'utf8')) : {}
  const configuredValue = (key) => [env[key], rootSettings()[key], extraDefaults[key]].find(value =>
    // Preserve a set-but-empty selector so driver validation rejects it instead of using a fallback.
    key === 'OM_KMS_DRIVER' ? value !== undefined : String(value ?? '').trim(),
  )
  const encryptionExplicitlyDisabled = ['0', 'false', 'no', 'n', 'off', 'disable', 'disabled'].includes(
    String(configuredValue('TENANT_DATA_ENCRYPTION') ?? '').trim().toLowerCase(),
  )
  const encryptionConfigured = ['OM_KMS_DRIVER', 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY', 'TENANT_DATA_ENCRYPTION_KEY', 'VAULT_ADDR', 'VAULT_TOKEN', 'VAULT_TOKEN_FILE'].some(key => configuredValue(key) !== undefined)
    || (encryptionExplicitlyDisabled && ['OM_SEARCH_TOKEN_INSTANCE_KEY', 'LOOKUP_HASH_PEPPER'].some(key => configuredValue(key) !== undefined))
  const freshEnvironment = !fs.existsSync(rootEnv) && !fs.existsSync(appEnv) && !encryptionConfigured
  const renderEncryptionValues = (text, values) => {
    try { return replaceValues(text, values) }
    catch { throw new Error('Cannot safely preserve supplied encryption configuration in .env. Restore the original environment file or retain the existing external configuration; do not edit or regenerate encryption keys.') }
  }
  const pendingDefaults = Object.fromEntries(Object.entries(extraDefaults).filter(([key]) => encryptionSettings.includes(key) && readEnvValue(rootEnv, key) === null).map(([key, value]) => [key, String(value)]))
  const pendingApp = fs.existsSync(appEnv) ? {} : Object.fromEntries(encryptionSettings.map(key => [key, configuredValue(key)]).filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)]))
  renderEncryptionValues('', { ...pendingDefaults, ...pendingApp })

  if (!fs.existsSync(rootEnv)) {
    writeEnvFileText(rootEnv, '# Open Mercato compose environment (generated by the hybrid starter)\n')
    log(`Created ${rootEnv}`)
  }

  let jwtSecret = readEnvValue(rootEnv, 'JWT_SECRET')
  if (!jwtSecret || !jwtSecret.trim()) jwtSecret = secretHex(32)

  const setSecret = (key, value) => {
    if (readEnvValue(rootEnv, key) !== null) return
    const serialized = encryptionSettings.includes(key) ? renderEncryptionValues('', { [key]: String(value) }).trimEnd().slice(key.length + 1) : value
    if (addEnvValue(rootEnv, key, serialized)) log(`  set ${key} (${secretFingerprint(value)})`)
  }
  const setValue = (key, value) => {
    if (addEnvValue(rootEnv, key, value)) log(`  set ${key}=${value}`)
  }

  setSecret('JWT_SECRET', jwtSecret)
  if (freshEnvironment) setSecret('TENANT_DATA_ENCRYPTION_FALLBACK_KEY', secretHex(32))
  const meiliKey = readEnvValue(rootEnv, 'MEILISEARCH_MASTER_KEY')?.trim() || secretHex(16)
  setSecret('MEILISEARCH_MASTER_KEY', meiliKey)
  setValue('APP_URL', `http://localhost:${readEnvValue(rootEnv, 'APP_PORT')?.trim() || '3000'}`)
  for (const [key, value] of Object.entries(extraDefaults)) {
    setSecret(key, String(value))
  }
  // Dev-default credentials, not secrets (see header). Set after extraDefaults
  // so a company preset — like anything already in .env — wins.
  setValue('OM_INIT_DEV_FALLBACK_EMAIL', 'superadmin@acme.com')
  setValue('OM_INIT_DEV_FALLBACK_PASSWORD', 'secret')
  const postgresPassword = readEnvValue(rootEnv, 'POSTGRES_PASSWORD')?.trim() || 'postgres'
  setValue('POSTGRES_PASSWORD', postgresPassword)
  // NOTE: MCP_SERVER_API_KEY is intentionally NOT generated here. `yarn dev`
  // provisions a real DB-backed key into .mercato/mcp-shared; a random env
  // value would shadow it and break OpenCode -> MCP authentication.

  if (!fs.existsSync(appEnv)) {
    if (fs.existsSync(appEnvExample)) {
      let content = fs.readFileSync(appEnvExample, 'utf8')
      content = replaceEnvLine(content, 'JWT_SECRET', jwtSecret)
      if (configuredValue('TENANT_DATA_ENCRYPTION_FALLBACK_KEY') === undefined) {
        content = replaceEnvLine(content, 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY', '')
      }
      const suppliedSettings = Object.fromEntries(encryptionSettings.map(key => [key, configuredValue(key)]).filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)]))
      content = renderEncryptionValues(content, suppliedSettings)
      content = replaceEnvLine(content, 'AUTH_SECRET', secretHex(32))
      if (configuredValue('LOOKUP_HASH_PEPPER') === undefined) {
        content = replaceEnvLine(content, 'LOOKUP_HASH_PEPPER', secretHex(32))
      }
      // 127.0.0.1, never `localhost`: on modern Windows localhost resolves
      // to ::1 first while the published container ports listen on IPv4.
      content = replaceEnvLine(
        content,
        'DATABASE_URL',
        `postgres://postgres:${postgresPassword}@127.0.0.1:5432/open-mercato`,
      )
      // The hybrid starter runs a meilisearch container, so point the app at it
      // (the example ships these commented out).
      content = uncommentEnvLine(content, 'MEILISEARCH_HOST', 'http://127.0.0.1:7700')
      content = uncommentEnvLine(content, 'MEILISEARCH_API_KEY', meiliKey)
      writeEnvFileText(appEnv, content)
      log(`Created ${appEnv} from .env.example (placeholder secrets replaced)`)
    } else {
      warn('apps/mercato/.env.example not found; skipping app .env creation')
    }
  } else {
    log('apps/mercato/.env already exists (left untouched)')
  }

  // The host-run `mercato` CLI (yarn initialize, yarn ... mcp:ensure-api-key)
  // loads apps/mercato/.env, NOT the root compose .env. The superadmin
  // identity must live there too: otherwise `initialize` seeds one admin while
  // MCP key provisioning resolves a different (default) owner, throws "owner
  // not found", and OpenCode never gets a key. Propagate the same values
  // (fill-missing-only, so a user's own app .env is never clobbered).
  if (fs.existsSync(appEnv)) {
    for (const key of ['OM_INIT_SUPERADMIN_EMAIL', 'OM_INIT_SUPERADMIN_PASSWORD', 'OM_INIT_DEV_FALLBACK_EMAIL', 'OM_INIT_DEV_FALLBACK_PASSWORD']) {
      const value = readEnvValue(rootEnv, key)?.trim()
      if (value && addEnvValue(appEnv, key, value)) log(`  set ${key} in apps/mercato/.env`)
    }
  }

  if (fs.existsSync(appEnv)) {
    const ownerEmail = readEnvValue(appEnv, 'OM_INIT_SUPERADMIN_EMAIL')?.trim()
      || readEnvValue(appEnv, 'OM_INIT_DEV_FALLBACK_EMAIL')?.trim()
    if (ownerEmail) addEnvValue(appEnv, 'OM_INIT_SUPERADMIN_EMAIL', ownerEmail)
  }

  const openCodePasswordChanged = ensureOpenCodePassword(repoRoot, env)
  return { rootEnv, appEnv, jwtSecret, openCodePasswordChanged }
}

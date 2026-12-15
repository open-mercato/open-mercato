#!/usr/bin/env node
import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const PUBLISHED_JWT_SECRETS = new Set([
  'change-me-dev-secret',
  'your-secure-jwt-secret-change-me',
  'om-ephemeral-integration-jwt-secret',
  'ci-ephemeral-test-jwt-secret-32-chars-min',
])

const PUBLISHED_PASSWORDS = new Set([
  'secret',
  'password',
  'changeme',
  'change-me',
  'change_me',
  'replace-me',
  'replace_me',
  'admin',
  'test',
  'demo',
  'om-ephemeral-superadmin-2026!',
])

const PUBLISHED_SECONDARY_SECRETS = {
  OM_SECURITY_MFA_SETUP_SECRET: new Set([
    'om-ephemeral-integration-mfa-setup-secret',
    'change-me-mfa-setup-secret',
  ]),
  FORMS_ENCRYPTION_MASTER_KEY: new Set([
    '6f6d2d657068656d6572616c2d696e746567726174696f6e2d666f726d732d31',
  ]),
  TENANT_DATA_ENCRYPTION_FALLBACK_KEY: new Set([
    'om-ephemeral-integration-fallback-key',
    'change-me-dev-key',
  ]),
  OM_HUB_OAUTH_STATE_KEY: new Set([
    'om-ephemeral-integration-oauth-state-key',
  ]),
  MOCK_GATEWAY_WEBHOOK_SECRET: new Set([
    'open-mercato-mock-dev-webhook-secret',
  ]),
  MOCK_CARRIER_WEBHOOK_SECRET: new Set([
    'open-mercato-mock-dev-carrier-webhook-secret',
  ]),
  MOCK_INBOUND_WEBHOOK_SECRET: new Set([
    'open-mercato-mock-dev-inbound-webhook-secret',
  ]),
}

const PERSISTENT_ENCRYPTION_KEYS = new Set([
  'FORMS_ENCRYPTION_MASTER_KEY',
  'TENANT_DATA_ENCRYPTION_FALLBACK_KEY',
])

const REQUIRED_PASSWORDS = [
  'OM_INIT_SUPERADMIN_PASSWORD',
  'OM_INIT_ADMIN_PASSWORD',
  'OM_INIT_EMPLOYEE_PASSWORD',
]

function normalize(value) {
  if (typeof value !== 'string') return ''
  return value.trim().replace(/^['"]|['"]$/g, '').trim()
}

function isTruthy(value) {
  const token = normalize(value).toLowerCase()
  return token === '1' || token === 'true' || token === 'yes' || token === 'on'
}

export function isUnsafePreviewJwtSecret(value) {
  const secret = normalize(value)
  if (!secret) return true
  if (Buffer.byteLength(secret, 'utf8') < 32) return true
  if (new Set(secret).size < 8) return true
  return PUBLISHED_JWT_SECRETS.has(secret.toLowerCase())
}

export function isUnsafePreviewPassword(value, env = process.env) {
  const password = normalize(value)
  if (!password) return true
  if (PUBLISHED_PASSWORDS.has(password.toLowerCase())) return true
  const configuredMin = Number.parseInt(normalize(env.OM_PASSWORD_MIN_LENGTH), 10)
  const minLength = Number.isFinite(configuredMin) && configuredMin > 12 ? configuredMin : 12
  if (password.length < minLength) return true
  const hasLower = /[a-z]/.test(password)
  const hasUpper = /[A-Z]/.test(password)
  const hasDigit = /\d/.test(password)
  const hasSpecial = /[^A-Za-z0-9]/.test(password)
  return !(hasLower && hasUpper && hasDigit && hasSpecial)
}

function isUnsafeSecondarySecret(key, value) {
  const secret = normalize(value)
  if (!secret) return false
  if (Buffer.byteLength(secret, 'utf8') < 32 || new Set(secret).size < 8) return true
  const published = PUBLISHED_SECONDARY_SECRETS[key]
  return Boolean(published && published.has(secret.toLowerCase()))
}

export function validatePreviewEnvironment(
  env = process.env,
  randomSource = (bytes) => randomBytes(bytes).toString('hex'),
) {
  const errors = []

  if (isUnsafePreviewJwtSecret(env.JWT_SECRET)) {
    const hasNextAuthOnly = !normalize(env.JWT_SECRET) && Boolean(normalize(env.NEXTAUTH_SECRET))
    errors.push(
      hasNextAuthOnly
        ? 'JWT_SECRET is required for preview deployments (NEXTAUTH_SECRET alone is not read by JWT signing); supply a unique high-entropy secret of at least 32 bytes.'
        : 'JWT_SECRET must be set to a unique high-entropy secret of at least 32 bytes (never a published default or placeholder).',
    )
  }

  for (const key of REQUIRED_PASSWORDS) {
    if (isUnsafePreviewPassword(env[key], env)) {
      errors.push(
        `${key} must be set to a unique per-environment password (at least 12 characters with uppercase, lowercase, digit, and symbol; never a published default).`,
      )
    }
  }

  if (isTruthy(env.OM_WEBHOOKS_ALLOW_PRIVATE_URLS)) {
    errors.push(
      'OM_WEBHOOKS_ALLOW_PRIVATE_URLS must not be enabled in QA or preview deployments.',
    )
  }

  const exportsMap = {
    OM_PREVIEW_DEPLOYMENT: '1',
    OM_WEBHOOKS_ALLOW_PRIVATE_URLS: '0',
    OM_TEST_MODE: '0',
    OM_LOGIN_DEMO_ACCOUNTS: 'false',
    SELF_SERVICE_ONBOARDING_ENABLED: normalize(env.SELF_SERVICE_ONBOARDING_ENABLED) || 'false',
    RATE_LIMIT_ENABLED: normalize(env.RATE_LIMIT_ENABLED) || 'true',
  }

  for (const key of Object.keys(PUBLISHED_SECONDARY_SECRETS)) {
    const current = normalize(env[key])
    if (!current) {
      if (normalize(env.DATABASE_URL) && PERSISTENT_ENCRYPTION_KEYS.has(key)) {
        errors.push(`${key} must be supplied and retained with a persistent preview database.`)
        continue
      }
      exportsMap[key] = randomSource(32)
      continue
    }
    if (isUnsafeSecondarySecret(key, current)) {
      errors.push(
        `${key} must not use a published default or weak value; unset it to generate a per-boot secret or provide a unique 32+ byte value.`,
      )
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    exports: exportsMap,
  }
}

export function formatShellExports(exportsMap) {
  return Object.entries(exportsMap)
    .map(([key, value]) => {
      if (!/^[A-Z][A-Z0-9_]*$/.test(key)) {
        throw new Error(`Invalid environment variable name: ${key}`)
      }
      const escaped = String(value).replace(/'/g, "'\\''")
      return `export ${key}='${escaped}'`
    })
    .join('\n') + '\n'
}

function runCli(argv) {
  const writeIndex = argv.indexOf('--write-env')
  const writePath = writeIndex >= 0 ? argv[writeIndex + 1] : null
  const result = validatePreviewEnvironment(process.env)
  if (!result.ok) {
    console.error('[preview] Refusing to start preview container due to missing or unsafe credentials/settings:')
    console.error('  Check JWT_SECRET (NEXTAUTH_SECRET alone is not read by JWT signing), OM_INIT_SUPERADMIN_PASSWORD, OM_INIT_ADMIN_PASSWORD, and OM_INIT_EMPLOYEE_PASSWORD.')
    console.error('  With DATABASE_URL, retain FORMS_ENCRYPTION_MASTER_KEY and TENANT_DATA_ENCRYPTION_FALLBACK_KEY with the database.')
    console.error('  Check optional preview keys and ensure OM_WEBHOOKS_ALLOW_PRIVATE_URLS is disabled.')
    console.error('[preview] Provide per-environment secrets (see .github/QA-DEPLOYMENT.md) and restart.')
    process.exit(1)
  }
  if (writePath) {
    writeFileSync(writePath, formatShellExports(result.exports), { encoding: 'utf8', mode: 0o600 })
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runCli(process.argv.slice(2))
}

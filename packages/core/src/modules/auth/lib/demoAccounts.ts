import { parseBooleanToken, parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'

export type DemoAccountRole = 'superadmin' | 'admin' | 'employee'

export type DemoAccountCandidate = {
  role: DemoAccountRole
  email: string
  password: string
}

export type LocalDevLoginGuidance = {
  envFile: '.env' | 'apps/mercato/.env'
  setupLogPattern: '.mercato/logs/*-dev-setup-runner.log'
  hasCustomInitPasswords: boolean
  hasScopedDemoAccounts: boolean
}

export type LocalDevContextOptions = {
  host?: string | null
  forwardedHost?: string | null
  requestUrl?: string | null
  isMonorepo?: boolean
}

export const DEMO_ACCOUNT_DEFAULT_PASSWORD = 'secret'

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ALLOWED_LOCAL_DEPLOY_ENVS = new Set(['local', 'development'])
const HOSTED_PLATFORM_ENV_KEYS = [
  'RAILWAY_ENVIRONMENT',
  'RAILWAY_PROJECT_ID',
  'VERCEL',
  'VERCEL_ENV',
  'FLY_APP_NAME',
  'RENDER',
  'HEROKU_APP_NAME',
  'KUBERNETES_SERVICE_HOST',
  'DOKPLOY_PROJECT_ID',
  'DOKPLOY_ENVIRONMENT',
] as const

const INIT_PASSWORD_ENV_KEYS = [
  'OM_INIT_SUPERADMIN_PASSWORD',
  'OM_INIT_ADMIN_PASSWORD',
  'OM_INIT_EMPLOYEE_PASSWORD',
] as const

function readEnvValue(env: Record<string, string | undefined>, key: string): string {
  const value = env[key]
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeHostname(raw: string): string | null {
  const first = raw.split(',')[0]?.trim().toLowerCase() ?? ''
  if (!first) return null
  if (first.startsWith('[')) {
    const end = first.indexOf(']')
    return end > 1 ? first.slice(1, end) : null
  }
  const colonCount = (first.match(/:/g) ?? []).length
  if (colonCount > 1) return first
  return first.split(':')[0] || null
}

export function isLoopbackHostname(rawHost?: string | null): boolean {
  if (!rawHost) return false
  const hostname = normalizeHostname(rawHost)
  if (!hostname) return false
  return (
    hostname === 'localhost'
    || hostname === '127.0.0.1'
    || hostname === '::1'
    || hostname.endsWith('.localhost')
  )
}

function isLoopbackUrlValue(rawUrl: string): boolean {
  if (!rawUrl) return true
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return isLoopbackHostname(parsed.hostname)
  } catch {
    return false
  }
}

export function isDemoInstance(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return readEnvValue(env, 'NODE_ENV').toLowerCase() !== 'development'
    && parseBooleanWithDefault(env.DEMO_MODE, true)
}

/**
 * Returns true only when the app is running in explicitly local development
 * (NODE_ENV=development, loopback host/URLs, no preview/QA/test/cloud markers).
 */
export function isExplicitLocalDevelopment(
  env: Record<string, string | undefined> = process.env,
  options: LocalDevContextOptions = {},
): boolean {
  if (readEnvValue(env, 'NODE_ENV').toLowerCase() !== 'development') return false
  if (parseBooleanToken(readEnvValue(env, 'OM_PREVIEW_DEPLOYMENT')) === true) return false
  if (parseBooleanToken(readEnvValue(env, 'OM_TEST_MODE')) === true) return false
  if (parseBooleanToken(readEnvValue(env, 'OM_INTEGRATION_TEST')) === true) return false

  const deployEnv = readEnvValue(env, 'DEPLOY_ENV').toLowerCase()
  if (deployEnv && !ALLOWED_LOCAL_DEPLOY_ENVS.has(deployEnv)) return false

  for (const key of HOSTED_PLATFORM_ENV_KEYS) {
    if (readEnvValue(env, key).length > 0) return false
  }

  const appUrl = readEnvValue(env, 'APP_URL')
  if (appUrl && !isLoopbackUrlValue(appUrl)) return false

  const publicAppUrl = readEnvValue(env, 'NEXT_PUBLIC_APP_URL')
  if (publicAppUrl && !isLoopbackUrlValue(publicAppUrl)) return false

  const forwardedHost = options.forwardedHost?.trim()
  if (forwardedHost && !isLoopbackHostname(forwardedHost)) return false

  const host = options.host?.trim()
  if (host && !isLoopbackHostname(host)) return false

  const requestUrl = options.requestUrl?.trim()
  if (requestUrl && !isLoopbackUrlValue(requestUrl)) return false

  return true
}

export function hasCustomInitPasswordOverrides(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return INIT_PASSWORD_ENV_KEYS.some((key) => {
    const value = readEnvValue(env, key)
    return value.length > 0 && value !== DEMO_ACCOUNT_DEFAULT_PASSWORD
  })
}

export function resolveLocalDevLoginGuidance(
  env: Record<string, string | undefined> = process.env,
  options: LocalDevContextOptions = {},
): LocalDevLoginGuidance | null {
  if (!isExplicitLocalDevelopment(env, options)) return null
  if (parseBooleanToken(readEnvValue(env, 'OM_LOGIN_DEMO_ACCOUNTS')) === false) return null

  const hasScopedDemoAccounts =
    parseBooleanToken(readEnvValue(env, 'OM_LOGIN_DEMO_ACCOUNTS')) === true
    && UUID_REGEX.test(readEnvValue(env, 'OM_LOGIN_DEMO_TENANT_ID'))
    && UUID_REGEX.test(readEnvValue(env, 'OM_LOGIN_DEMO_ORGANIZATION_ID'))

  return {
    envFile: options.isMonorepo ? 'apps/mercato/.env' : '.env',
    setupLogPattern: '.mercato/logs/*-dev-setup-runner.log',
    hasCustomInitPasswords: hasCustomInitPasswordOverrides(env),
    hasScopedDemoAccounts,
  }
}

/**
 * Lists the accounts `mercato init` seeds for explicitly local development when
 * they still use the documented local bootstrap default password (`'secret'`).
 * Custom `OM_INIT_*_PASSWORD` overrides are never exposed, and non-local,
 * preview, QA, or production profiles always return an empty list.
 */
export function resolveDemoAccountCandidates(
  env: Record<string, string | undefined> = process.env,
  options: LocalDevContextOptions = {},
): DemoAccountCandidate[] {
  if (!isExplicitLocalDevelopment(env, options)) return []
  if (parseBooleanToken(readEnvValue(env, 'OM_LOGIN_DEMO_ACCOUNTS')) !== true) return []

  const superadminEmail = readEnvValue(env, 'OM_INIT_SUPERADMIN_EMAIL') || 'superadmin@acme.com'
  const domain = superadminEmail.split('@')[1] ?? ''
  const derivedEmail = (prefix: string) => (domain ? `${prefix}@${domain}` : '')
  const entries: Array<{ role: DemoAccountRole; email: string; passwordKey: string }> = [
    { role: 'superadmin', email: superadminEmail, passwordKey: 'OM_INIT_SUPERADMIN_PASSWORD' },
    { role: 'admin', email: readEnvValue(env, 'OM_INIT_ADMIN_EMAIL') || derivedEmail('admin'), passwordKey: 'OM_INIT_ADMIN_PASSWORD' },
    { role: 'employee', email: readEnvValue(env, 'OM_INIT_EMPLOYEE_EMAIL') || derivedEmail('employee'), passwordKey: 'OM_INIT_EMPLOYEE_PASSWORD' },
  ]

  const seen = new Set<string>()
  const candidates: DemoAccountCandidate[] = []
  for (const entry of entries) {
    if (!entry.email.includes('@')) continue
    const key = entry.email.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const configuredPassword = readEnvValue(env, entry.passwordKey)
    if (configuredPassword && configuredPassword !== DEMO_ACCOUNT_DEFAULT_PASSWORD) {
      continue
    }
    candidates.push({ role: entry.role, email: entry.email, password: DEMO_ACCOUNT_DEFAULT_PASSWORD })
  }
  return candidates
}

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
  forwardedFor?: string | null
  realIp?: string | null
  cfConnectingIp?: string | null
  forwarded?: string | null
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

function isLoopbackIpv4(value: string): boolean {
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value)
  if (!match) return false
  for (let i = 1; i <= 3; i += 1) {
    const part = match[i]
    if (part.length > 1 && part.startsWith('0')) return false
    const num = Number(part)
    if (!Number.isInteger(num) || num < 0 || num > 255) return false
  }
  return true
}

function isLoopbackIpValue(raw: string): boolean {
  let candidate = raw.trim()
  if (!candidate) return false

  if (candidate.startsWith('[')) {
    const closing = candidate.indexOf(']')
    if (closing <= 1) return false
    const remainder = candidate.slice(closing + 1)
    if (remainder.length > 0 && !/^:\d+$/.test(remainder)) return false
    candidate = candidate.slice(1, closing)
  } else {
    const colonCount = (candidate.match(/:/g) ?? []).length
    if (colonCount === 1) {
      const [hostPart, portPart] = candidate.split(':')
      if (!hostPart || !/^\d+$/.test(portPart ?? '')) return false
      candidate = hostPart
    }
  }

  const lower = candidate.toLowerCase()
  if (isLoopbackIpv4(lower)) return true
  if (lower === '::1' || lower === '0:0:0:0:0:0:0:1') return true
  if (lower.startsWith('::ffff:')) {
    const mapped = lower.slice('::ffff:'.length)
    return isLoopbackIpv4(mapped) || mapped === '7f00:1' || mapped === '7f00:0001'
  }
  return false
}

function areAllLoopbackIpEntries(raw: string): boolean {
  const entries = raw.split(',')
  if (entries.length === 0) return false
  return entries.every((entry) => isLoopbackIpValue(entry))
}

function areAllLoopbackHostEntries(raw: string): boolean {
  const entries = raw.split(',')
  if (entries.length === 0) return false
  return entries.every((entry) => {
    const trimmed = entry.trim()
    return trimmed.length > 0 && isLoopbackHostname(trimmed)
  })
}

function splitQuotedHeader(raw: string, delimiter: ',' | ';'): string[] | null {
  const parts: string[] = []
  let current = ''
  let inQuotes = false
  let escaped = false
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (inQuotes) {
      if (ch === '\\') {
        current += ch
        escaped = true
      } else if (ch === '"') {
        current += ch
        inQuotes = false
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"') {
      current += ch
      inQuotes = true
    } else if (ch === delimiter) {
      parts.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  if (inQuotes || escaped) return null
  parts.push(current)
  return parts
}

function unquoteForwardedValue(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (!trimmed.startsWith('"')) {
    return trimmed.includes('"') ? null : trimmed
  }
  if (trimmed.length < 2 || !trimmed.endsWith('"')) return null
  let unquoted = ''
  let escaped = false
  for (let i = 1; i < trimmed.length - 1; i += 1) {
    const ch = trimmed[i]
    if (escaped) {
      unquoted += ch
      escaped = false
    } else if (ch === '\\') {
      escaped = true
    } else if (ch === '"') {
      return null
    } else {
      unquoted += ch
    }
  }
  return escaped ? null : unquoted
}

function isLoopbackForwardedHeader(raw: string): boolean {
  const elements = splitQuotedHeader(raw, ',')
  if (!elements || elements.length === 0) return false
  for (const element of elements) {
    const trimmedElement = element.trim()
    if (!trimmedElement) return false
    const params = splitQuotedHeader(trimmedElement, ';')
    if (!params || params.length === 0) return false
    for (const param of params) {
      const trimmedParam = param.trim()
      if (!trimmedParam) continue
      const eqIndex = trimmedParam.indexOf('=')
      if (eqIndex <= 0) return false
      const key = trimmedParam.slice(0, eqIndex).trim().toLowerCase()
      const value = unquoteForwardedValue(trimmedParam.slice(eqIndex + 1))
      if (value === null) return false
      if (key === 'for' && !isLoopbackIpValue(value)) return false
      if (key === 'host' && !isLoopbackHostname(value)) return false
    }
  }
  return true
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
  if (forwardedHost && !areAllLoopbackHostEntries(forwardedHost)) return false

  const forwardedFor = options.forwardedFor?.trim()
  if (forwardedFor && !areAllLoopbackIpEntries(forwardedFor)) return false

  const realIp = options.realIp?.trim()
  if (realIp && !areAllLoopbackIpEntries(realIp)) return false

  const cfConnectingIp = options.cfConnectingIp?.trim()
  if (cfConnectingIp && !areAllLoopbackIpEntries(cfConnectingIp)) return false

  const forwarded = options.forwarded?.trim()
  if (forwarded && !isLoopbackForwardedHeader(forwarded)) return false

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

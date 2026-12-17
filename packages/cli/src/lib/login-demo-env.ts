import fs from 'node:fs'
import { parseEnv } from 'node:util'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'

export type LoginDemoScope = { tenantId: string; organizationId: string }

type LoginDemoEnvOptions = {
  env: Record<string, string | undefined>
  skipDemoUsers: boolean
}

const ENV_KEYS = {
  enabled: 'OM_LOGIN_DEMO_ACCOUNTS',
  tenantId: 'OM_LOGIN_DEMO_TENANT_ID',
  organizationId: 'OM_LOGIN_DEMO_ORGANIZATION_ID',
} as const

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

function isLoopbackUrl(rawUrl: string): boolean {
  if (!rawUrl) return true
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host.endsWith('.localhost')
  } catch {
    return false
  }
}

/**
 * `mercato init` seeds the demo accounts for local development. It enables the
 * login-page list for exactly that tenant, so a fresh install shows the accounts
 * without extra setup. Never in production, preview/QA, non-local deployments,
 * never without the demo users, never with self-service onboarding (which
 * neutralizes them), and never when the operator switched the list off with
 * OM_LOGIN_DEMO_ACCOUNTS=false.
 */
export function shouldEnableLoginDemoAccounts({ env, skipDemoUsers }: LoginDemoEnvOptions): boolean {
  if (skipDemoUsers) return false
  if ((env.NODE_ENV ?? '').trim().toLowerCase() === 'production') return false
  if (parseBooleanToken((env.OM_PREVIEW_DEPLOYMENT ?? '').trim()) === true) return false
  if (parseBooleanToken((env.OM_TEST_MODE ?? '').trim()) === true) return false
  if (parseBooleanToken((env.OM_INTEGRATION_TEST ?? '').trim()) === true) return false
  const deployEnv = (env.DEPLOY_ENV ?? '').trim().toLowerCase()
  if (deployEnv && !ALLOWED_LOCAL_DEPLOY_ENVS.has(deployEnv)) return false
  for (const key of HOSTED_PLATFORM_ENV_KEYS) {
    if ((env[key] ?? '').trim().length > 0) return false
  }
  if (!isLoopbackUrl((env.APP_URL ?? '').trim())) return false
  if (!isLoopbackUrl((env.NEXT_PUBLIC_APP_URL ?? '').trim())) return false
  if (parseBooleanToken((env.SELF_SERVICE_ONBOARDING_ENABLED ?? '').trim()) === true) return false
  if (parseBooleanToken((env[ENV_KEYS.enabled] ?? '').trim()) === false) return false
  return true
}

function upsertEnvLine(content: string, key: string, value: string): string {
  const pattern = new RegExp(`^[ \\t]*#?[ \\t]*${key}=.*$`, 'm')
  if (pattern.test(content)) return content.replace(pattern, `${key}=${value}`)
  const separator = content.length === 0 || content.endsWith('\n') ? '' : '\n'
  return `${content}${separator}${key}=${value}\n`
}

/**
 * Writes the login demo-account switch and scope into .env content. Returns
 * null when the file already opts out with OM_LOGIN_DEMO_ACCOUNTS=false.
 */
export function applyLoginDemoAccountsEnv(content: string, scope: LoginDemoScope): string | null {
  const current = parseEnv(content)
  if (parseBooleanToken((current[ENV_KEYS.enabled] ?? '').trim()) === false) return null
  const hasAnyKey = Object.values(ENV_KEYS).some((key) => new RegExp(`^[ \\t]*#?[ \\t]*${key}=`, 'm').test(content))
  let next = content
  if (!hasAnyKey) {
    const separator = next.length === 0 || next.endsWith('\n') ? '' : '\n'
    next += `${separator}\n# Demo accounts on the login page, written by \`mercato init\` for the tenant it seeded.\n`
  }
  next = upsertEnvLine(next, ENV_KEYS.enabled, 'true')
  next = upsertEnvLine(next, ENV_KEYS.tenantId, scope.tenantId)
  next = upsertEnvLine(next, ENV_KEYS.organizationId, scope.organizationId)
  return next
}

export function writeLoginDemoAccountsEnv(envPath: string, scope: LoginDemoScope): boolean {
  const content = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : ''
  const next = applyLoginDemoAccountsEnv(content, scope)
  if (next === null) return false
  if (next !== content) fs.writeFileSync(envPath, next)
  return true
}

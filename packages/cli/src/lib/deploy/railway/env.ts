import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { assertSafeVariables, formatVariableValue } from './redaction'

export type RailwayServiceRole = 'app' | 'worker'

const SENSITIVE_LOCAL_ONLY_KEYS = new Set([
  'RAILWAY_API_TOKEN',
  'RAILWAY_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'NPM_TOKEN',
  'VERCEL_TOKEN',
  'AWS_PROFILE',
])

const APP_ONLY_SECRET_KEYS = new Set([
  'JWT_SECRET',
  'JWT_SECRET_FILE',
  'AUTH_SECRET',
  'AUTH_SECRET_FILE',
  'NEXTAUTH_SECRET',
  'NEXTAUTH_SECRET_FILE',
])

export function assertEnvFileSafeInGit(envFile: string): void {
  const resolved = resolve(envFile)
  const dir = dirname(resolved)
  const inGitRepo = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: dir,
    stdio: 'ignore',
  })
  if (inGitRepo.status !== 0) return
  const tracked = spawnSync('git', ['ls-files', '--error-unmatch', '--', resolved], {
    cwd: dir,
    stdio: 'ignore',
  })
  if (tracked.status === 0) {
    throw new Error(
      `Refusing to use ${envFile} because it is tracked by Git. Remove it from Git (\`git rm --cached ${envFile}\`), rotate any leaked secrets, and ensure .gitignore ignores .env*.`,
    )
  }
  const ignoreCheck = spawnSync('git', ['check-ignore', '--quiet', '--', resolved], {
    cwd: dir,
    stdio: 'ignore',
  })
  if (ignoreCheck.status !== 0) {
    throw new Error(
      `Refusing to use ${envFile} because it is not ignored by Git. Add \`.env.*\` (with \`!.env.example\`) to .gitignore first.`,
    )
  }
}

export function resolveEnvFile(cwd: string, requested?: string): string {
  const candidates = requested ? [requested] : ['.env.production', '.env']
  for (const candidate of candidates) {
    const path = resolve(cwd, candidate)
    if (existsSync(path)) {
      assertEnvFileSafeInGit(path)
      return path
    }
  }
  throw new Error(`Environment file not found. Checked: ${candidates.join(', ')}.`)
}

export function parseEnvFile(contents: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const normalized = line.startsWith('export ') ? line.slice(7).trim() : line
    const separator = normalized.indexOf('=')
    if (separator <= 0) continue
    const key = normalized.slice(0, separator).trim()
    let value = normalized.slice(separator + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    result[key] = value.replace(/\\n/g, '\n')
  }
  return result
}

const LEGACY_TOKEN_TRANSITION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

export function generateProtectedSecrets(
  existing: Record<string, string>,
  options?: { now?: Date },
): Record<string, string> {
  const hasLegacyAuthSecret = Boolean(existing.AUTH_SECRET || existing.NEXTAUTH_SECRET)
  const needsLegacyTokenTransition =
    !existing.AUTH_TOKEN_SECRET &&
    hasLegacyAuthSecret &&
    !existing.AUTH_TOKEN_SECRET_LEGACY_CUTOVER_AT
  const secrets: Record<string, string> = {
    AUTH_SECRET: existing.AUTH_SECRET || randomBytes(64).toString('hex'),
    JWT_SECRET: existing.JWT_SECRET || randomBytes(64).toString('hex'),
    AUTH_TOKEN_SECRET: existing.AUTH_TOKEN_SECRET || randomBytes(64).toString('hex'),
    TENANT_DATA_ENCRYPTION_FALLBACK_KEY:
      existing.TENANT_DATA_ENCRYPTION_FALLBACK_KEY || randomBytes(32).toString('base64url'),
    QUEUE_PAYLOAD_ENCRYPTION_KEY:
      existing.QUEUE_PAYLOAD_ENCRYPTION_KEY || randomBytes(32).toString('base64'),
  }
  if (needsLegacyTokenTransition) {
    const now = options?.now ?? new Date()
    secrets.AUTH_TOKEN_SECRET_LEGACY_CUTOVER_AT = new Date(
      now.getTime() + LEGACY_TOKEN_TRANSITION_WINDOW_MS,
    ).toISOString()
  }
  return secrets
}

export function computeRailwayVariables(input: {
  env: Record<string, string>
  role: RailwayServiceRole
  workerEnabled: boolean
  appUrl?: string
  protectedSecrets: Record<string, string>
  railwayToken?: string
  allowedSecretKeys?: string[]
}): Record<string, string> {
  const variables: Record<string, string> = {
    ...input.env,
    ...input.protectedSecrets,
    DATABASE_URL: '${{Postgres.DATABASE_URL}}',
    REDIS_URL: '${{Redis.REDIS_URL}}',
    CACHE_STRATEGY: 'redis',
    NODE_ENV: 'production',
    NEXT_TELEMETRY_DISABLED: '1',
    PORT: '3000',
    OM_AI_PROVIDER: input.env.OM_AI_PROVIDER || 'openai',
    OM_AI_MODEL: input.env.OM_AI_MODEL || 'gpt-5.4-mini',
    OM_MCP_MUTATION_MODE: input.env.OM_MCP_MUTATION_MODE || 'approval',
    QUEUE_STRATEGY: 'async',
    NEXT_PUBLIC_QUEUE_STRATEGY: 'async',
    QUEUE_PAYLOAD_ENCRYPTION_MODE: input.env.QUEUE_PAYLOAD_ENCRYPTION_MODE || 'write',
    AUTO_SPAWN_WORKERS: input.role === 'app' && !input.workerEnabled ? 'true' : 'false',
    OM_AUTO_SPAWN_WORKERS: input.role === 'app' && !input.workerEnabled ? 'true' : 'false',
  }

  if (input.appUrl) {
    variables.APP_URL = input.appUrl
    if (input.role === 'app') {
      variables.NEXT_PUBLIC_APP_URL = input.appUrl
    }
  }

  for (const key of SENSITIVE_LOCAL_ONLY_KEYS) {
    delete variables[key]
  }
  if (input.role === 'worker') {
    for (const key of APP_ONLY_SECRET_KEYS) {
      delete variables[key]
    }
    for (const key of Object.keys(variables)) {
      if (key.startsWith('NEXT_PUBLIC_') && key !== 'NEXT_PUBLIC_QUEUE_STRATEGY') {
        delete variables[key]
      }
    }
  }
  assertSafeVariables(variables, {
    railwayToken: input.railwayToken,
    allowedKeys: input.allowedSecretKeys,
  })
  return variables
}

export function formatVariablePlan(
  variables: Record<string, string>,
  railwayToken?: string,
): string[] {
  return Object.keys(variables)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((key) => `+ ADD ${key}=${formatVariableValue(key, variables[key] ?? '', railwayToken)}`)
}

export function writeGeneratedSecrets(envFile: string, secrets: Record<string, string>): void {
  const resolved = resolve(envFile)
  const ignoreCheck = spawnSync('git', ['check-ignore', '--quiet', '--', resolved], {
    cwd: dirname(resolved),
    stdio: 'ignore',
  })
  if (ignoreCheck.status !== 0) {
    throw new Error(`Refusing --write-env because ${envFile} is not ignored by Git.`)
  }
  const existing = readFileSync(envFile, 'utf8')
  const missing = Object.entries(secrets).filter(([key]) => !new RegExp(`^${key}=`, 'm').test(existing))
  if (missing.length === 0) return
  const suffix = missing.map(([key, value]) => `${key}=${value}`).join('\n')
  writeFileSync(envFile, `${existing.trimEnd()}\n\n# DO NOT COMMIT: generated for Railway deployment\n${suffix}\n`, {
    mode: 0o600,
  })
}

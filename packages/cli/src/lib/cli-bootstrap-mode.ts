import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'

export type CliBootstrapMode = 'none' | 'server-start' | 'dev-supervisor' | 'full' | 'database-migrate'

const BOOTSTRAP_FREE_COMMANDS = new Set([
  'generate',
  'module',
  'deploy',
  'db',
  'init',
  'agentic:init',
  'telemetry',
  'theme',
  'eject',
  'test',
  'test:integration',
  'test:integration:coverage',
  'test:integration:spec-coverage',
  'test:ephemeral',
  'test:ephemeral:stop',
  'test:integration:interactive',
  'umes:list',
  'umes:inspect',
  'umes:check',
  'help',
  '--help',
  '-h',
])

export function resolveCliBootstrapMode(argv: readonly string[]): CliBootstrapMode {
  const [, , first, second, ...args] = argv
  if (first === 'db' && second === 'migrate' && !args.some((arg) => arg === '--help' || arg === '-h')) {
    return 'database-migrate'
  }
  if (!first || BOOTSTRAP_FREE_COMMANDS.has(first)) return 'none'
  if (first === 'server' && second === 'dev') return 'dev-supervisor'
  if (first === 'server' && second === 'start') return 'server-start'
  return 'full'
}

export type ApmProcessRole = 'worker' | 'scheduler'

export function resolveApmProcessRole(argv: readonly string[]): ApmProcessRole | null {
  const [, , first, second, ...args] = argv
  if (args.some((arg) => arg === '--help' || arg === '-h')) return null
  if (first === 'queue' && second === 'worker') return 'worker'
  if (first === 'scheduler' && second === 'start') return 'scheduler'
  return null
}

export function requiresDatabaseRuntimeForMigration(env: NodeJS.ProcessEnv = process.env): boolean {
  const configured = env.OM_TENANT_RLS?.trim()
  return Boolean(configured) && parseBooleanToken(configured) !== false
}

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
  'ui',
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

const ENCRYPTION_POLICY_SERVICE_COMMANDS = new Set([
  'queue:worker',
  'scheduler:start',
  'search:worker',
  'ai_assistant:mcp:serve',
  'ai_assistant:mcp:serve-http',
  'workflows:start-worker',
  'channel_discord:start-gateway',
])

export function isEncryptionPolicyServiceCommand(moduleName: string | undefined, commandName: string | undefined): boolean {
  return ENCRYPTION_POLICY_SERVICE_COMMANDS.has(`${moduleName}:${commandName}`)
}

export function isHelpRequest(args: string[]): boolean {
  return args.some((arg) => arg === '--help' || arg === '-h')
}

export function resolveCliBootstrapMode(argv: readonly string[]): CliBootstrapMode {
  const [, , first, second, ...args] = argv
  if (first === 'db' && second === 'migrate' && !isHelpRequest(args)) {
    return 'database-migrate'
  }
  if (!first || BOOTSTRAP_FREE_COMMANDS.has(first)) return 'none'
  if (first === 'server' && second === 'dev') return 'dev-supervisor'
  if (first === 'server' && second === 'start') return 'server-start'
  return 'full'
}

export function requiresDatabaseRuntimeForMigration(env: NodeJS.ProcessEnv = process.env): boolean {
  const configured = env.OM_TENANT_RLS?.trim()
  return Boolean(configured) && parseBooleanToken(configured) !== false
}

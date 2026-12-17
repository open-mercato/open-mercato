import fs from 'node:fs/promises'
import path from 'node:path'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import {
  assertProtectedFilePermissions,
  assertStaffSessionToken,
  callPrivacyApi,
  PrivacyCliError,
  readConfidentialInput,
  type PrivacyCliClientConfig,
} from './lib/cliClient'

const ALLOWED_CLI_FLAGS = new Set([
  'url',
  'token-file',
  'input',
  'idempotency-key',
  'state',
  'right',
  'source',
  'receipt',
  'organization-id',
  'page',
  'page-size',
  'version',
  'action',
  'plan',
  'disposition',
])

const RETENTION_CLI_FLAGS = new Set([
  'url',
  'token-file',
  'tenant',
  'all-tenants',
  'apply',
  'plan-hash',
  'register-schedule',
])

const RETENTION_BOOLEAN_FLAGS = new Set(['all-tenants', 'apply', 'register-schedule'])

const OPERATION_STATUS_CLI_FLAGS = new Set(['url', 'token-file'])

const PURGE_TENANT_CLI_FLAGS = new Set([
  'url',
  'token-file',
  'tenant',
  'apply',
  'plan-hash',
  'confirm',
  'out',
])

const PURGE_TENANT_BOOLEAN_FLAGS = new Set(['apply'])

const FORBIDDEN_ACTOR_FLAGS = new Set(['actor-id', 'actor', 'user-id', 'as-root', 'bypass-auth'])

type ParsedFlags = {
  positional: string[]
  flags: Record<string, string>
}

export function parseCliArgs(
  args: string[],
  options: {
    allowedFlags?: ReadonlySet<string>
    booleanFlags?: ReadonlySet<string>
  } = {},
): ParsedFlags {
  const allowedFlags = options.allowedFlags ?? ALLOWED_CLI_FLAGS
  const booleanFlags = options.booleanFlags ?? new Set<string>()
  const positional: string[] = []
  const flags: Record<string, string> = {}
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      const key = eq > 2 ? arg.slice(2, eq) : arg.slice(2)
      if (FORBIDDEN_ACTOR_FLAGS.has(key)) {
        throw new PrivacyCliError('validation_failed', `Caller-supplied --${key} is rejected; actor is derived from staff session credentials.`)
      }
      if (!allowedFlags.has(key)) {
        throw new PrivacyCliError('validation_failed', `Unknown or disallowed CLI option: --${key}.`)
      }
      if (eq > 2) {
        flags[key] = arg.slice(eq + 1)
      } else if (booleanFlags.has(key)) {
        flags[key] = 'true'
      } else {
        const next = args[i + 1]
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next
          i += 1
        } else {
          flags[key] = 'true'
        }
      }
    } else {
      positional.push(arg)
    }
  }
  return { positional, flags }
}

async function resolveClientConfig(
  flags: Record<string, string>,
  fetchImpl?: typeof fetch,
): Promise<PrivacyCliClientConfig> {
  const baseUrl = flags.url || process.env.OM_API_URL || process.env.APP_URL || 'http://localhost:3000'
  let token = process.env.OM_PRIVACY_STAFF_TOKEN || process.env.OM_STAFF_TOKEN || ''
  if (flags['token-file']) {
    await assertProtectedFilePermissions(flags['token-file'])
    token = (await fs.readFile(flags['token-file'], 'utf8')).trim()
  }
  assertStaffSessionToken(token)
  return { baseUrl, token, fetchImpl }
}

export async function runPrivacyRequestsCli(
  rest: string[],
  deps: {
    fetchImpl?: typeof fetch
    stdout?: (line: string) => void
  } = {},
): Promise<void> {
  const stdout = deps.stdout ?? ((line: string) => console.log(line))
  const [subcommand, ...rawArgs] = rest
  if (!subcommand || subcommand === '--help' || subcommand === 'help') {
    stdout(
      'Usage: mercato privacy requests <create|list|show|verify|preview|review|schedule|approve|status|close> [args] [--url <url>] [--token-file <path>]',
    )
    return
  }

  const { positional, flags } = parseCliArgs(rawArgs)
  const client = await resolveClientConfig(flags, deps.fetchImpl)

  switch (subcommand) {
    case 'create': {
      const input = await readConfidentialInput(flags.input)
      const idempotencyKey =
        flags['idempotency-key'] ||
        (typeof input.idempotencyKey === 'string' ? input.idempotencyKey : undefined)
      const { idempotencyKey: _ignored, ...body } = input
      void _ignored
      const { data } = await callPrivacyApi(client, {
        method: 'POST',
        path: '/api/privacy/requests',
        body,
        idempotencyKey,
      })
      stdout(JSON.stringify({ id: data.id, receipt: data.receipt, state: data.state, updatedAt: data.updatedAt }))
      return
    }

    case 'list': {
      const qs = new URLSearchParams()
      if (flags.state) qs.set('state', flags.state)
      if (flags.right) qs.set('right', flags.right)
      if (flags.source) qs.set('source', flags.source)
      if (flags.receipt) qs.set('receipt', flags.receipt)
      if (flags['organization-id']) qs.set('organizationId', flags['organization-id'])
      if (flags.page) qs.set('page', flags.page)
      if (flags['page-size']) qs.set('pageSize', flags['page-size'])
      const suffix = qs.toString() ? `?${qs.toString()}` : ''
      const { data } = await callPrivacyApi<{ items?: Array<Record<string, unknown>>; total?: number }>(client, {
        method: 'GET',
        path: `/api/privacy/requests${suffix}`,
      })
      stdout(
        JSON.stringify({
          total: data.total ?? 0,
          items: (data.items ?? []).map((row) => ({
            id: row.id,
            receipt: row.receipt,
            requestedRight: row.requestedRight,
            source: row.source,
            state: row.state,
            receivedAt: row.receivedAt,
            reviewTargetAt: row.reviewTargetAt,
            linkedRunId: row.linkedRunId ?? null,
            linkedRunStatus: row.linkedRunStatus ?? null,
          })),
        }),
      )
      return
    }

    case 'show':
    case 'status': {
      const requestId = positional[0]
      if (!requestId) throw new PrivacyCliError('validation_failed', `Missing <request-id> for ${subcommand}.`)
      const { data } = await callPrivacyApi(client, {
        method: 'GET',
        path: `/api/privacy/requests/${encodeURIComponent(requestId)}`,
      })
      stdout(
        JSON.stringify({
          id: data.id,
          receipt: data.receipt,
          requestedRight: data.requestedRight,
          state: data.state,
          hasVerifiedSubject: data.hasVerifiedSubject,
          linkedRunId: data.linkedRunId ?? null,
          linkedRunStatus: data.linkedRunStatus ?? null,
          linkedRunAction: data.linkedRunAction ?? null,
          disposition: data.disposition ?? null,
          updatedAt: data.updatedAt,
          nextAction: data.nextAction,
        }),
      )
      return
    }

    case 'verify': {
      const requestId = positional[0]
      if (!requestId) throw new PrivacyCliError('validation_failed', 'Missing <request-id> for verify.')
      const input = await readConfidentialInput(flags.input)
      const expectedUpdatedAt =
        flags.version ||
        (typeof input.expectedUpdatedAt === 'string' ? input.expectedUpdatedAt : undefined)
      const { expectedUpdatedAt: _ignored, ...body } = input
      void _ignored
      const { data } = await callPrivacyApi(client, {
        method: 'POST',
        path: `/api/privacy/requests/${encodeURIComponent(requestId)}/verify`,
        body,
        expectedUpdatedAt,
      })
      stdout(JSON.stringify({ id: data.id, receipt: data.receipt, state: data.state, updatedAt: data.updatedAt }))
      return
    }

    case 'preview': {
      const requestId = positional[0]
      const action = flags.action
      if (!requestId || !action) {
        throw new PrivacyCliError('validation_failed', 'Usage: mercato privacy requests preview <request-id> --action <export|anonymize|hard_delete>')
      }
      const { data } = await callPrivacyApi(client, {
        method: 'POST',
        path: `/api/privacy/requests/${encodeURIComponent(requestId)}/actions/preview`,
        body: { action },
      })
      stdout(
        JSON.stringify({
          action: data.action,
          planReference: data.planReference,
          planDigest: data.planDigest,
          totals: data.totals,
          blockers: data.blockers,
          requiresIndependentApproval: data.requiresIndependentApproval,
          expiresAt: data.expiresAt,
        }),
      )
      return
    }

    case 'review': {
      const requestId = positional[0]
      const action = flags.action
      const planReference = flags.plan
      if (!requestId || !planReference) {
        throw new PrivacyCliError('validation_failed', 'Usage: mercato privacy requests review <request-id> --plan <reference> [--action <action>] --version <updatedAt>')
      }
      const { data } = await callPrivacyApi(client, {
        method: 'POST',
        path: `/api/privacy/requests/${encodeURIComponent(requestId)}/actions/review`,
        body: action ? { action, planReference } : { planReference },
        expectedUpdatedAt: flags.version,
      })
      stdout(
        JSON.stringify({
          attemptId: data.attemptId,
          reviewToken: data.reviewToken,
          phrase: data.phrase,
          expiresAt: data.expiresAt,
          requiresIndependentApproval: data.requiresIndependentApproval,
          requestVersion: data.requestVersion,
        }),
      )
      return
    }

    case 'schedule': {
      const requestId = positional[0]
      if (!requestId) throw new PrivacyCliError('validation_failed', 'Missing <request-id> for schedule.')
      const input = await readConfidentialInput(flags.input)
      const expectedUpdatedAt =
        flags.version ||
        (typeof input.expectedUpdatedAt === 'string' ? input.expectedUpdatedAt : undefined)
      const { expectedUpdatedAt: _ignored, ...body } = input
      void _ignored
      const { data } = await callPrivacyApi(client, {
        method: 'POST',
        path: `/api/privacy/requests/${encodeURIComponent(requestId)}/actions/confirm`,
        body,
        expectedUpdatedAt,
      })
      stdout(
        JSON.stringify({
          attemptId: data.attemptId,
          runId: data.runId ?? null,
          status: data.status,
          linkedRunStatus: data.linkedRunStatus ?? null,
        }),
      )
      return
    }

    case 'approve': {
      const requestId = positional[0]
      if (!requestId) throw new PrivacyCliError('validation_failed', 'Missing <request-id> for approve.')
      const input = await readConfidentialInput(flags.input)
      const { data } = await callPrivacyApi(client, {
        method: 'POST',
        path: `/api/privacy/requests/${encodeURIComponent(requestId)}/actions/approve`,
        body: input,
      })
      stdout(JSON.stringify({ id: data.id, state: data.state, linkedRunId: data.linkedRunId, linkedRunStatus: data.linkedRunStatus }))
      return
    }

    case 'close': {
      const requestId = positional[0]
      const disposition = flags.disposition
      if (!requestId || !disposition) {
        throw new PrivacyCliError('validation_failed', 'Usage: mercato privacy requests close <request-id> --disposition <code> --version <updatedAt>')
      }
      const { data } = await callPrivacyApi(client, {
        method: 'POST',
        path: `/api/privacy/requests/${encodeURIComponent(requestId)}/close`,
        body: { disposition },
        expectedUpdatedAt: flags.version,
      })
      stdout(JSON.stringify({ id: data.id, receipt: data.receipt, state: data.state, disposition: data.disposition, updatedAt: data.updatedAt }))
      return
    }

    default:
      throw new PrivacyCliError('validation_failed', `Unknown privacy requests subcommand: ${subcommand}`)
  }
}

export async function runPrivacyRetentionCli(
  rest: string[],
  deps: {
    fetchImpl?: typeof fetch
    stdout?: (line: string) => void
  } = {},
): Promise<void> {
  const stdout = deps.stdout ?? ((line: string) => console.log(line))
  if (rest[0] === '--help' || rest[0] === 'help') {
    stdout(
      'Usage: mercato privacy retention [--tenant <id>] [--all-tenants] [--apply --plan-hash <token>] [--register-schedule] [--url <url>] [--token-file <path>]',
    )
    return
  }

  const { positional, flags } = parseCliArgs(rest, {
    allowedFlags: RETENTION_CLI_FLAGS,
    booleanFlags: RETENTION_BOOLEAN_FLAGS,
  })
  if (positional.length > 0) {
    throw new PrivacyCliError('validation_failed', `Unexpected positional argument(s): ${positional.join(', ')}`)
  }

  const registerSchedule = flags['register-schedule'] === 'true'
  const apply = flags.apply === 'true'
  const allTenants = flags['all-tenants'] === 'true'
  const planHash = flags['plan-hash']
  const tenantId = flags.tenant

  if (registerSchedule && (apply || planHash || tenantId || allTenants)) {
    throw new PrivacyCliError(
      'validation_failed',
      '--register-schedule cannot be combined with --apply, --plan-hash, --tenant, or --all-tenants.',
    )
  }
  if (apply && (!planHash || planHash === 'true')) {
    throw new PrivacyCliError('validation_failed', '--apply requires --plan-hash <token>.')
  }
  if (!apply && planHash) {
    throw new PrivacyCliError('validation_failed', '--plan-hash requires --apply.')
  }
  if (apply && allTenants) {
    throw new PrivacyCliError(
      'validation_failed',
      '--apply cannot be combined with --all-tenants; apply requires a separate valid tenant plan per tenant.',
    )
  }
  if (allTenants && tenantId) {
    throw new PrivacyCliError('validation_failed', 'Pass either --tenant <id> or --all-tenants, not both.')
  }
  if (tenantId === 'true') {
    throw new PrivacyCliError('validation_failed', '--tenant requires a tenant UUID.')
  }

  const client = await resolveClientConfig(flags, deps.fetchImpl)

  if (registerSchedule) {
    const { data } = await callPrivacyApi(client, {
      method: 'PUT',
      path: '/api/privacy/retention/schedule',
      body: {},
    })
    stdout(JSON.stringify(data))
    return
  }

  if (apply) {
    const body: Record<string, unknown> = { planHash }
    if (tenantId) body.tenantId = tenantId
    const { data } = await callPrivacyApi(client, {
      method: 'POST',
      path: '/api/privacy/retention/apply',
      body,
    })
    stdout(JSON.stringify({ operationId: data.operationId, status: data.status }))
    return
  }

  const previewBody: Record<string, unknown> = {}
  if (tenantId) previewBody.tenantId = tenantId
  if (allTenants) previewBody.scope = 'installation'
  const { data } = await callPrivacyApi(client, {
    method: 'POST',
    path: '/api/privacy/retention/preview',
    body: previewBody,
  })
  stdout(JSON.stringify(data))
}

export async function runPrivacyOperationStatusCli(
  rest: string[],
  deps: {
    fetchImpl?: typeof fetch
    stdout?: (line: string) => void
  } = {},
): Promise<void> {
  const stdout = deps.stdout ?? ((line: string) => console.log(line))
  if (!rest[0] || rest[0] === '--help' || rest[0] === 'help') {
    stdout('Usage: mercato privacy operation-status <operationId> [--url <url>] [--token-file <path>]')
    return
  }

  const { positional, flags } = parseCliArgs(rest, {
    allowedFlags: OPERATION_STATUS_CLI_FLAGS,
  })
  const operationId = positional[0]
  if (!operationId || positional.length > 1) {
    throw new PrivacyCliError('validation_failed', 'Usage: mercato privacy operation-status <operationId>')
  }

  const client = await resolveClientConfig(flags, deps.fetchImpl)
  const { data } = await callPrivacyApi(client, {
    method: 'GET',
    path: `/api/privacy/operations/${encodeURIComponent(operationId)}`,
  })
  stdout(JSON.stringify(data))
}

async function writeSafeReportFile(outPath: string, payload: unknown): Promise<void> {
  const resolvedPath = path.resolve(outPath)
  const parentDir = path.dirname(resolvedPath)
  const parentStat = await fs.lstat(parentDir).catch(() => null)
  if (!parentStat || !parentStat.isDirectory() || parentStat.isSymbolicLink()) {
    throw new PrivacyCliError('validation_failed', `Refusing to write --out report into unsafe or missing directory: ${parentDir}`)
  }
  const existing = await fs.lstat(resolvedPath).catch(() => null)
  if (existing) {
    throw new PrivacyCliError('validation_failed', `Refusing to overwrite existing --out report path: ${resolvedPath}`)
  }
  const handle = await fs.open(resolvedPath, 'wx', 0o600)
  try {
    await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  } finally {
    await handle.close()
  }
}

export async function runPrivacyPurgeTenantCli(
  rest: string[],
  deps: {
    fetchImpl?: typeof fetch
    stdout?: (line: string) => void
  } = {},
): Promise<void> {
  const stdout = deps.stdout ?? ((line: string) => console.log(line))
  if (!rest[0] || rest[0] === '--help' || rest[0] === 'help') {
    stdout(
      'Usage: mercato privacy purge-tenant --tenant <id> [--apply --plan-hash <token> --confirm <phrase>] [--out <report.json>] [--url <url>] [--token-file <path>]',
    )
    return
  }

  const { positional, flags } = parseCliArgs(rest, {
    allowedFlags: PURGE_TENANT_CLI_FLAGS,
    booleanFlags: PURGE_TENANT_BOOLEAN_FLAGS,
  })
  if (positional.length > 0) {
    throw new PrivacyCliError('validation_failed', `Unexpected positional argument(s): ${positional.join(', ')}`)
  }

  const tenantId = flags.tenant
  const apply = flags.apply === 'true'
  const planHash = flags['plan-hash']
  const confirm = flags.confirm
  const outPath = flags.out

  if (!tenantId || tenantId === 'true') {
    throw new PrivacyCliError('validation_failed', '--tenant <id> is required.')
  }
  if (outPath === 'true') {
    throw new PrivacyCliError('validation_failed', '--out requires a file path.')
  }
  if (apply) {
    if (!planHash || planHash === 'true') {
      throw new PrivacyCliError('validation_failed', '--apply requires --plan-hash <token>.')
    }
    if (!confirm || confirm === 'true') {
      throw new PrivacyCliError('validation_failed', '--apply requires --confirm <phrase>.')
    }
  } else {
    if (planHash) {
      throw new PrivacyCliError('validation_failed', '--plan-hash requires --apply.')
    }
    if (confirm) {
      throw new PrivacyCliError('validation_failed', '--confirm requires --apply.')
    }
  }

  const client = await resolveClientConfig(flags, deps.fetchImpl)

  if (apply) {
    const { data } = await callPrivacyApi(client, {
      method: 'POST',
      path: '/api/privacy/tenants/purge/apply',
      body: {
        tenantId,
        planHash,
        confirmationText: confirm,
      },
    })
    if (outPath) {
      await writeSafeReportFile(outPath, data)
    }
    stdout(JSON.stringify({ operationId: data.operationId, status: data.status }))
    return
  }

  const { data } = await callPrivacyApi(client, {
    method: 'POST',
    path: '/api/privacy/tenants/purge/preview',
    body: { tenantId },
  })
  if (outPath) {
    await writeSafeReportFile(outPath, data)
  }
  stdout(JSON.stringify(data))
}

function handleCliError(error: unknown): void {
  if (error instanceof PrivacyCliError) {
    console.error(`[privacy] ${error.code}: ${error.message}`)
    process.exitCode = 1
    return
  }
  console.error(`[privacy] unexpected_error: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}

const requestsCommand: ModuleCli = {
  command: 'requests',
  async run(rest) {
    try {
      await runPrivacyRequestsCli(rest)
    } catch (error) {
      handleCliError(error)
    }
  },
}

const retentionCommand: ModuleCli = {
  command: 'retention',
  async run(rest) {
    try {
      await runPrivacyRetentionCli(rest)
    } catch (error) {
      handleCliError(error)
    }
  },
}

const operationStatusCommand: ModuleCli = {
  command: 'operation-status',
  async run(rest) {
    try {
      await runPrivacyOperationStatusCli(rest)
    } catch (error) {
      handleCliError(error)
    }
  },
}

const purgeTenantCommand: ModuleCli = {
  command: 'purge-tenant',
  async run(rest) {
    try {
      await runPrivacyPurgeTenantCli(rest)
    } catch (error) {
      handleCliError(error)
    }
  },
}

const cliCommands = [requestsCommand, retentionCommand, purgeTenantCommand, operationStatusCommand]

export default cliCommands

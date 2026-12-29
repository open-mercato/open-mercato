import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { Tenant } from './data/entities'
import {
  areLegalEntityIdentitiesEqual,
  legalEntityIdentitySchema,
  normalizeLegalEntityIdentity,
  type LegalEntityService,
} from './lib/legalEntity'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runTenantHardPurge, TenantHardPurgeError, type TenantHardPurgeResult } from './lib/tenantHardPurge'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type SetLegalEntityCliArgs = {
  file: string
  scope: 'instance' | 'tenant'
  tenantId: string | null
  dryRun: boolean
}

export function parseSetLegalEntityArgs(rest: string[]): SetLegalEntityCliArgs {
  let file = ''
  let scope: 'instance' | 'tenant' = 'instance'
  let tenantId: string | null = null
  let dryRun = false

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]
    if (arg === '--file') {
      file = rest[i + 1] ?? ''
      i += 1
    } else if (arg.startsWith('--file=')) {
      file = arg.slice('--file='.length)
    } else if (arg === '--scope') {
      const value = (rest[i + 1] ?? '').trim().toLowerCase()
      if (value !== 'instance' && value !== 'tenant') {
        throw new Error(`Invalid --scope "${value}". Expected "instance" or "tenant".`)
      }
      scope = value
      i += 1
    } else if (arg.startsWith('--scope=')) {
      const value = arg.slice('--scope='.length).trim().toLowerCase()
      if (value !== 'instance' && value !== 'tenant') {
        throw new Error(`Invalid --scope "${value}". Expected "instance" or "tenant".`)
      }
      scope = value
    } else if (arg === '--tenant-id') {
      tenantId = (rest[i + 1] ?? '').trim() || null
      i += 1
    } else if (arg.startsWith('--tenant-id=')) {
      tenantId = arg.slice('--tenant-id='.length).trim() || null
    } else if (arg === '--dry-run') {
      dryRun = true
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }

  if (!file.trim()) {
    throw new Error('Missing required --file <path.json> option.')
  }
  if (scope === 'tenant') {
    if (!tenantId || !UUID_RE.test(tenantId)) {
      throw new Error('--scope tenant requires a valid UUID via --tenant-id <uuid>.')
    }
  } else if (tenantId) {
    throw new Error('--tenant-id cannot be used with --scope instance.')
  }

  return { file: resolve(file), scope, tenantId, dryRun }
}

export async function runSetLegalEntityCommand(
  args: SetLegalEntityCliArgs,
  deps: {
    legalEntityService: LegalEntityService
    em: EntityManager
    log?: (message: string) => void
  },
): Promise<{ status: 'unchanged' | 'updated' | 'dry-run'; scope: string }> {
  const log = deps.log ?? ((msg: string) => console.log(msg))

  let rawText: string
  try {
    rawText = readFileSync(args.file, 'utf8')
  } catch (err) {
    throw new Error(`Cannot read legal entity file "${args.file}": ${err instanceof Error ? err.message : String(err)}`)
  }

  let rawJson: unknown
  try {
    rawJson = JSON.parse(rawText)
  } catch (err) {
    throw new Error(`Invalid JSON in "${args.file}": ${err instanceof Error ? err.message : String(err)}`)
  }

  const parsed = legalEntityIdentitySchema.safeParse(rawJson)
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`).join('; ')
    throw new Error(`Legal entity validation failed: ${details}`)
  }
  const desired = normalizeLegalEntityIdentity(parsed.data)

  if (args.scope === 'tenant' && args.tenantId) {
    const tenant = await deps.em.findOne(Tenant, { id: args.tenantId, deletedAt: null })
    if (!tenant) {
      throw new Error(`Tenant not found: ${args.tenantId}`)
    }
  }

  const targetScope = { tenantId: args.scope === 'tenant' ? args.tenantId : null }
  const scopeLabel = args.scope === 'tenant' ? `tenant:${args.tenantId}` : 'instance'
  const existing = await deps.legalEntityService.resolve({ scope: targetScope })

  if (areLegalEntityIdentitiesEqual(existing.identity, desired)) {
    log(`Legal entity (${scopeLabel}): unchanged`)
    return { status: 'unchanged', scope: scopeLabel }
  }

  if (args.dryRun) {
    log(`Legal entity (${scopeLabel}): dry-run — would ${existing.identity ? 'update' : 'create'} (${desired.name})`)
    return { status: 'dry-run', scope: scopeLabel }
  }

  await deps.legalEntityService.save({ scope: targetScope, identity: desired })
  log(`Legal entity (${scopeLabel}): ${existing.identity ? 'updated' : 'created'} (${desired.name})`)
  return { status: 'updated', scope: scopeLabel }
}

const setLegalEntityCommand: ModuleCli = {
  command: 'set-legal-entity',
  async run(rest: string[]) {
    const args = parseSetLegalEntityArgs(rest)
    const container = await createRequestContainer()
    const legalEntityService = container.resolve<LegalEntityService>('legalEntityService')
    const em = container.resolve<EntityManager>('em')
    await runSetLegalEntityCommand(args, { legalEntityService, em })
  },
}

export type PurgeTenantCliArgs = {
  tenantId: string
  dryRun: boolean
  confirm: string | null
  json: boolean
}

export function parsePurgeTenantArgs(rest: string[]): PurgeTenantCliArgs {
  let tenantId = ''
  let dryRun = false
  let confirm: string | null = null
  let json = false
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]
    if (arg === '--tenant-id' || arg === '--tenant') {
      tenantId = (rest[i + 1] ?? '').trim()
      i += 1
    } else if (arg.startsWith('--tenant-id=')) {
      tenantId = arg.slice('--tenant-id='.length).trim()
    } else if (arg.startsWith('--tenant=')) {
      tenantId = arg.slice('--tenant='.length).trim()
    } else if (arg === '--confirm') {
      confirm = (rest[i + 1] ?? '').trim() || null
      i += 1
    } else if (arg.startsWith('--confirm=')) {
      confirm = arg.slice('--confirm='.length).trim() || null
    } else if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--json') {
      json = true
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  if (!UUID_RE.test(tenantId)) throw new Error('Missing or invalid --tenant-id <uuid>.')
  if (!dryRun && confirm?.toLowerCase() !== tenantId.toLowerCase()) {
    throw new Error('Refusing to purge without confirmation. Re-run with --confirm <tenant-id> (or use --dry-run to preview).')
  }
  return { tenantId, dryRun, confirm, json }
}

export function formatPurgeTenantReport(result: TenantHardPurgeResult): string[] {
  const lines = [
    `${result.dryRun ? 'Dry run' : 'Purged'} tenant ${result.tenantId}: ${result.totalRows} row(s) across ${result.tables.length} table(s)`,
  ]
  for (const entry of result.tables) lines.push(`  ${entry.table.padEnd(48)} ${String(entry.rows).padStart(8)}  (${entry.strategy})`)
  if (result.dryRun) {
    lines.push('Note: ON DELETE CASCADE child tables without tenant_id are deleted by PostgreSQL cascade and omitted from dry-run counts.')
  } else {
    lines.push(`Cache cleared: ${result.externalCleanup.cacheCleared ? 'yes' : 'no'}; search entities purged: ${result.externalCleanup.searchPurgedEntities}`)
  }
  return lines
}

const purgeTenantCommand: ModuleCli = {
  command: 'purge-tenant',
  async run(rest: string[]) {
    const args = parsePurgeTenantArgs(rest)
    const container = await createRequestContainer()
    const em = container.resolve<EntityManager>('em')
    try {
      const result = await runTenantHardPurge(em, container, { tenantId: args.tenantId, dryRun: args.dryRun, confirm: args.confirm, actorId: 'cli' })
      if (args.json) console.log(JSON.stringify(result))
      else for (const line of formatPurgeTenantReport(result)) console.log(line)
    } catch (error) {
      if (isCrudHttpError(error)) {
        const message = typeof error.body?.error === 'string' ? error.body.error : `HTTP ${error.status}`
        throw new Error(`Tenant purge refused (${error.status}): ${message}`)
      }
      if (error instanceof TenantHardPurgeError) {
        throw new Error(`Tenant purge refused (${error.code}): ${error.message.replace('[internal] ', '')}`)
      }
      throw error
    }
  },
}

export default [setLegalEntityCommand, purgeTenantCommand]

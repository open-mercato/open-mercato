import { parseModuleCliOptions } from '@open-mercato/shared/lib/cli/parseModuleCliOptions'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import type { EntityManager } from '@mikro-orm/postgresql'
import { runWithCacheTenant, type CacheStrategy } from '@open-mercato/cache'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { ModuleConfigService } from './lib/module-config-service'
import { restoreInstanceDefaultsStrict } from './lib/module-config-service'
import { collectInstanceConfigDefaults } from './lib/instance-defaults'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import {
  envDisablesAutoIndexing,
  SEARCH_AUTO_INDEX_CONFIG_KEY,
  SEARCH_AUTO_INDEX_CONFIG_MODULE,
} from '@open-mercato/shared/lib/search/auto-indexing'
import { Tenant } from '../directory/data/entities'
import {
  collectCacheStats,
  executeCachePurge,
  previewCachePurge,
  type CachePurgeRequest,
} from './lib/cache-cli'
import { touchGeneratedBarrels } from './lib/touchGeneratedBarrels'
import { runUpgradeActionsCli, UPGRADE_ACTIONS_CLI_HELP } from './lib/upgrade-actions-cli'

type ParsedArgs = Record<string, string | boolean>

export const STRUCTURAL_CACHE_REQUESTS: CachePurgeRequest[] = [
  { kind: 'pattern', pattern: 'nav:*' },
  { kind: 'segment', segment: 'admin-nav' },
  { kind: 'segment', segment: 'portal-nav' },
]

type CacheScope = {
  label: string
  tenantId: string | null
}

function parseArgs(rest: string[]): ParsedArgs {
  return parseModuleCliOptions(rest, { skipEmptyKeys: true, consumeEmptyValues: true })
}

function stringOption(args: ParsedArgs, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const raw = args[key]
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (trimmed.length > 0) return trimmed
  }
  return undefined
}

function flagEnabled(args: ParsedArgs, ...keys: string[]): boolean {
  for (const key of keys) {
    const raw = args[key]
    if (raw === undefined) continue
    if (raw === true) return true
    if (typeof raw === 'string') {
      const parsed = parseBooleanToken(raw)
      return parsed === null ? true : parsed
    }
  }
  return false
}

function splitListOption(raw: string | undefined): string[] {
  if (!raw) return []
  const seen = new Set<string>()
  const values: string[] = []
  for (const item of raw.split(',')) {
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    values.push(trimmed)
  }
  return values
}

async function resolveCacheScopes(
  em: EntityManager,
  args: ParsedArgs,
): Promise<CacheScope[]> {
  const explicitTenantId = stringOption(args, 'tenant', 'tenantId')
  const globalOnly = flagEnabled(args, 'global')
  const allTenants = flagEnabled(args, 'all-tenants', 'allTenants')

  if (explicitTenantId && globalOnly) {
    throw new Error('Cannot combine `--tenant` with `--global`.')
  }
  if (explicitTenantId && allTenants) {
    throw new Error('Cannot combine `--tenant` with `--all-tenants`.')
  }
  if (globalOnly && allTenants) {
    throw new Error('Cannot combine `--global` with `--all-tenants`.')
  }

  if (explicitTenantId) {
    return [{ label: `tenant:${explicitTenantId}`, tenantId: explicitTenantId }]
  }

  if (globalOnly) {
    return [{ label: 'global', tenantId: null }]
  }

  if (!allTenants) {
    return [{ label: 'global', tenantId: null }]
  }

  const tenants = await em.find(Tenant, { deletedAt: null }, { orderBy: { name: 'asc' } })
  const scopes: CacheScope[] = [{ label: 'global', tenantId: null }]
  const seen = new Set<string>()
  for (const tenant of tenants) {
    const tenantId = typeof tenant.id === 'string' ? tenant.id : ''
    if (!tenantId || seen.has(tenantId)) continue
    seen.add(tenantId)
    scopes.push({ label: `tenant:${tenantId}`, tenantId })
  }
  return scopes
}

function resolveCachePurgeRequest(args: ParsedArgs): CachePurgeRequest {
  if (flagEnabled(args, 'all')) return { kind: 'all' }

  const segment = stringOption(args, 'segment')
  if (segment) return { kind: 'segment', segment }

  const tags = splitListOption(stringOption(args, 'tag', 'tags'))
  if (tags.length > 0) return { kind: 'tags', tags }

  const keys = splitListOption(stringOption(args, 'key', 'keys'))
  if (keys.length > 0) return { kind: 'keys', keys }

  const ids = splitListOption(stringOption(args, 'id', 'ids'))
  if (ids.length > 0) return { kind: 'ids', ids }

  const pattern = stringOption(args, 'pattern')
  if (pattern) return { kind: 'pattern', pattern }

  throw new Error(
    'Choose a purge target: `--all`, `--segment <id>`, `--tag <tag1,tag2>`, `--key <key1,key2>`, `--id <token1,token2>`, or `--pattern <glob>`.',
  )
}

export function isCacheHelpFlag(arg: string): boolean {
  return arg === 'help' || arg === '--help' || arg === '-h'
}

function printCacheHelp() {
  console.log('🧹 Cache CLI')
  console.log('')
  console.log('🚀 Usage:')
  console.log('  yarn mercato configs cache stats [--tenant <id> | --global | --all-tenants] [--json]')
  console.log('  yarn mercato configs cache purge --all [--tenant <id> | --global | --all-tenants] [--dry-run] [--json]')
  console.log('  yarn mercato configs cache purge --segment <segment> [--tenant <id> | --global | --all-tenants] [--dry-run] [--json]')
  console.log('  yarn mercato configs cache purge --tag <tag1,tag2> [--tenant <id> | --global | --all-tenants] [--dry-run] [--json]')
  console.log('  yarn mercato configs cache purge --key <key1,key2> [--tenant <id> | --global | --all-tenants] [--dry-run] [--json]')
  console.log('  yarn mercato configs cache purge --id <token1,token2> [--tenant <id> | --global | --all-tenants] [--dry-run] [--json]')
  console.log('  yarn mercato configs cache purge --pattern <glob> [--tenant <id> | --global | --all-tenants] [--dry-run] [--json]')
  console.log('  yarn mercato configs cache structural [--tenant <id> | --global | --all-tenants] [--touch-generated] [--dry-run] [--json]')
  console.log('')
  console.log('ℹ️ Notes:')
  console.log('  `stats` mirrors the cache admin page segment overview for CRUD/widget caches.')
  console.log('  `purge --id` removes every key whose name contains the provided token (for example a user id or entity id).')
  console.log('  `structural` targets navigation/sidebar caches. Add `--touch-generated` only for explicit stale-compiler recovery.')
  console.log('  When no scope flag is supplied, this command uses the global cache scope only.')
}

async function disposeContainer(container: unknown) {
  const disposable = container as { dispose?: () => Promise<void> }
  if (typeof disposable.dispose === 'function') {
    await disposable.dispose()
  }
}

async function runCacheStats(args: ParsedArgs) {
  const json = flagEnabled(args, 'json')
  const container = await createRequestContainer()
  try {
    const em = container.resolve('em') as EntityManager
    const cache = container.resolve('cache') as CacheStrategy
    const scopes = await resolveCacheScopes(em, args)
    const results = []
    for (const scope of scopes) {
      const stats = await runWithCacheTenant(scope.tenantId, async () => collectCacheStats(cache))
      results.push({ scope: scope.label, ...stats })
    }

    if (json) {
      console.log(JSON.stringify(results, null, 2))
      return
    }

    for (const result of results) {
      console.log(`🔎 [cache] scope=${result.scope} totalKeys=${result.totalKeys} generatedAt=${result.generatedAt}`)
      if (result.segments.length === 0) {
        console.log('  ∅ segments: none')
        continue
      }
      for (const segment of result.segments) {
        console.log(`  • ${segment.segment} (${segment.keyCount})${segment.path ? ` ${segment.path}` : ''}`)
      }
    }
  } finally {
    await disposeContainer(container)
  }
}

async function runCachePurgeRequest(
  args: ParsedArgs,
  request: CachePurgeRequest,
  emitOutput = true,
) {
  const json = flagEnabled(args, 'json')
  const quiet = flagEnabled(args, 'quiet')
  const dryRun = flagEnabled(args, 'dry-run', 'dryRun')
  const container = await createRequestContainer()
  try {
    const em = container.resolve('em') as EntityManager
    const cache = container.resolve('cache') as CacheStrategy
    const scopes = await resolveCacheScopes(em, args)
    const results = []

    for (const scope of scopes) {
      const result = await runWithCacheTenant(scope.tenantId, async () =>
        dryRun ? previewCachePurge(cache, request) : executeCachePurge(cache, request)
      )
      results.push({
        scope: scope.label,
        dryRun,
        request,
        deleted: result.deleted,
        keyCount: result.keys.length,
        keys: result.keys,
        note: result.note,
      })
    }

    if (json && emitOutput) {
      console.log(JSON.stringify(results, null, 2))
      return results
    }

    if (quiet || !emitOutput) {
      return results
    }

    for (const result of results) {
      console.log(`${result.dryRun ? '🧪' : '🧹'} [cache] scope=${result.scope} deleted=${result.deleted}${result.dryRun ? ' (dry-run)' : ''}`)
      if (result.note) console.log(`  ℹ️ note: ${result.note}`)
      if (result.keys.length > 0) {
        for (const key of result.keys) {
          console.log(`  • ${key}`)
        }
      }
    }
    return results
  } finally {
    await disposeContainer(container)
  }
}

async function runCachePurge(args: ParsedArgs) {
  await runCachePurgeRequest(args, resolveCachePurgeRequest(args))
}

async function runStructuralCachePurge(args: ParsedArgs) {
  const json = flagEnabled(args, 'json')
  const structuralResults: Array<{
    request: CachePurgeRequest
    results: Awaited<ReturnType<typeof runCachePurgeRequest>>
  }> = []
  for (const request of STRUCTURAL_CACHE_REQUESTS) {
    const results = await runCachePurgeRequest(args, request, !json)
    structuralResults.push({ request, results })
  }
  if (json) {
    console.log(JSON.stringify(structuralResults, null, 2))
  }
  if (flagEnabled(args, 'touch-generated', 'touchGenerated')) {
    const quiet = flagEnabled(args, 'quiet')
    try {
      touchGeneratedBarrels({ quiet: quiet || json })
    } catch (err) {
      if (!quiet && !json) {
        console.warn(
          `[structural] failed to touch generated barrels: ${(err as Error).message ?? err}`,
        )
      }
    }
  }
}

const restoreDefaults: ModuleCli = {
  command: 'restore-defaults',
  async run() {
    const entries = collectInstanceConfigDefaults()
    if (entries.length === 0) {
      console.log('[configs] No enabled modules declared instance configuration defaults.')
      return
    }

    const container = await createRequestContainer()
    try {
      let service: ModuleConfigService
      try {
        service = container.resolve('moduleConfigService') as ModuleConfigService
      } catch {
        throw new Error('[configs] moduleConfigService is not registered in the container.')
      }

      const restored =
        typeof service.restoreDefaultsStrict === 'function'
          ? await service.restoreDefaultsStrict(entries, { force: true })
          : await restoreInstanceDefaultsStrict(container, entries, { force: true })

      const vectorEntry = entries.find(
        (entry) =>
          entry.moduleId === SEARCH_AUTO_INDEX_CONFIG_MODULE &&
          entry.name === SEARCH_AUTO_INDEX_CONFIG_KEY,
      )
      if (vectorEntry) {
        const defaultEnabled = vectorEntry.value === true
        const disabledByEnv = !defaultEnabled && envDisablesAutoIndexing()
        console.log(
          `[configs] Vector auto-indexing default set to ${defaultEnabled ? 'enabled' : 'disabled'}${
            disabledByEnv
              ? ' (forced by OM_DISABLE_VECTOR_SEARCH_AUTOINDEXING or legacy DISABLE_VECTOR_SEARCH_AUTOINDEXING)'
              : ''
          }.`,
        )
      }

      const restoredKeys = entries.map((entry) => `${entry.ownerModuleId}:${entry.moduleId}.${entry.name}`).join(', ')
      console.log(
        `[configs] Restored ${restored.length} instance configuration default(s) (${restoredKeys}).`,
      )
    } finally {
      await disposeContainer(container)
    }
  },
}

function isQuietCliOutput(): boolean {
  return process.env.OM_CLI_QUIET === '1' || process.env.MERCATO_QUIET === '1'
}

const upgradeActionsCommand: ModuleCli = {
  command: 'upgrade-actions',
  help: UPGRADE_ACTIONS_CLI_HELP,
  handlesHelp: true,
  async run(rest) {
    const interactive = Boolean(process.stdout.isTTY) && !isQuietCliOutput()
    const exitCode = await runUpgradeActionsCli(rest, {
      io: {
        line: (text) => console.log(text),
        error: (text) => console.error(text),
        progress: interactive ? (text) => process.stdout.write(text) : null,
      },
      openScope: async () => {
        const container = await createRequestContainer()
        return {
          scope: { container, em: container.resolve('em') as EntityManager },
          close: async () => {
            const disposable = container as unknown as { dispose?: () => Promise<void> }
            if (typeof disposable.dispose === 'function') await disposable.dispose()
          },
        }
      },
    })
    if (exitCode !== 0) process.exitCode = exitCode
  },
}

const help: ModuleCli = {
  command: 'help',
  async run() {
    console.log('⚙️ Configs CLI')
    console.log('')
    console.log('🚀 Usage: yarn mercato configs restore-defaults')
    console.log('  Ensures global module configuration defaults exist.')
    console.log('')
    console.log('🚀 Usage: yarn mercato configs upgrade-actions <list|up|down> --tenant <uuid> --organization <uuid>')
    console.log('  Lists, applies or reverts module upgrade actions for one organization.')
    console.log('')
    printCacheHelp()
  },
}

const cacheCommand: ModuleCli = {
  command: 'cache',
  // Prints subcommand-aware help itself, so the dispatcher must forward --help/-h here.
  handlesHelp: true,
  async run(rest) {
    const [subcommand, ...subRest] = rest
    const args = parseArgs(subRest)

    // `handlesHelp` makes this command responsible for the guarantee the dispatcher gives
    // everywhere else, so a help flag anywhere wins over the subcommand — otherwise
    // `configs cache purge --help` would purge the cache it was only asked to describe.
    if (!subcommand || rest.some(isCacheHelpFlag)) {
      printCacheHelp()
      return
    }

    if (subcommand === 'stats') {
      await runCacheStats(args)
      return
    }

    if (subcommand === 'purge') {
      await runCachePurge(args)
      return
    }

    if (subcommand === 'structural') {
      await runStructuralCachePurge(args)
      return
    }

    throw new Error(`Unknown cache subcommand "${subcommand}".`)
  },
}

export default [restoreDefaults, cacheCommand, upgradeActionsCommand, help]

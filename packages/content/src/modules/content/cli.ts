import path from 'node:path'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { parseModuleCliOptions } from '@open-mercato/shared/lib/cli/parseModuleCliOptions'
import './commands/legal-documents'
import { runImportLegalDocuments } from './lib/importer'

function splitCsv(value: unknown): string[] | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
}

const importLegalDocuments: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance',
  command: 'import-legal-documents',
  async run(rest) {
    const parsed = parseModuleCliOptions(rest)
    const dirArg = typeof parsed.dir === 'string' ? parsed.dir.trim() : ''
    if (!dirArg) {
      console.error(
        'Usage: mercato content import-legal-documents --dir <path> [--scope instance|tenant] [--tenant-id <uuid>] [--kinds terms,privacy] [--locales en,pl] [--publish] [--allow-unconfigured-identity] [--dry-run]',
      )
      process.exitCode = 1
      return
    }

    const rawScope = typeof parsed.scope === 'string' ? parsed.scope.trim().toLowerCase() : 'instance'
    if (rawScope !== 'instance' && rawScope !== 'tenant') {
      console.error(`Invalid --scope "${rawScope}". Expected "instance" or "tenant".`)
      process.exitCode = 1
      return
    }

    const tenantId =
      typeof parsed['tenant-id'] === 'string'
        ? parsed['tenant-id'].trim()
        : typeof parsed.tenantId === 'string'
          ? parsed.tenantId.trim()
          : null

    const container = await createRequestContainer()
    const outcome = await runImportLegalDocuments(container, {
      dir: path.resolve(process.cwd(), dirArg),
      scope: rawScope,
      tenantId,
      kinds: splitCsv(parsed.kinds),
      locales: splitCsv(parsed.locales),
      publish: parsed.publish === true || parsed.publish === 'true',
      allowUnconfiguredIdentity:
        parsed['allow-unconfigured-identity'] === true ||
        parsed['allow-unconfigured-identity'] === 'true',
      dryRun: parsed['dry-run'] === true || parsed['dry-run'] === 'true',
    })

    for (const item of outcome.results) {
      const versionPart = item.version !== undefined ? ` v${item.version}` : ''
      const hashPart = item.contentHash ? ` (${item.contentHash.slice(0, 19)}…)` : ''
      console.log(`[content:import-legal-documents] ${item.kind} [${item.locales.join(',')}]: ${item.action}${versionPart}${hashPart}`)
    }

    if (!outcome.ok) {
      if (outcome.error) console.error(`[content:import-legal-documents] ERROR: ${outcome.error}`)
      if (outcome.hint) console.error(`[content:import-legal-documents] Configure identity first:\n  ${outcome.hint}`)
      process.exitCode = outcome.exitCode || 1
    }
  },
}

export default [importLegalDocuments]

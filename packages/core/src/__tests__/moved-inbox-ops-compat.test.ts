import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

type ExportTarget = string | { '@open-mercato/source'?: string | string[]; types?: string; default?: string }

const coreRoot = resolve(__dirname, '../..')
const inboxOpsRoot = resolve(coreRoot, '../inbox-ops/src/modules/inbox_ops')
const compatRoot = join(coreRoot, 'src/compat/modules/inbox_ops')
const compatLocalesRoot = join(coreRoot, 'src/compat/locales/inbox_ops')
const compatSnapshotsRoot = join(coreRoot, 'src/compat/migration-snapshots/inbox_ops')

const corePackageJson: {
  exports: Record<string, ExportTarget>
  peerDependencies: Record<string, string>
  peerDependenciesMeta: Record<string, { optional?: boolean }>
} = JSON.parse(readFileSync(join(coreRoot, 'package.json'), 'utf8'))

function walkFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      results.push(...walkFiles(full))
    } else {
      results.push(full)
    }
  }
  return results.sort()
}

function resolveFromCore(specifiers: string[], conditions: string[]): Record<string, string> {
  const script = [
    "const { createRequire } = require('node:module')",
    `const requireFromCore = createRequire(${JSON.stringify(join(coreRoot, 'package.json'))})`,
    'const resolved = {}',
    'for (const specifier of JSON.parse(process.argv[1])) {',
    '  try { resolved[specifier] = requireFromCore.resolve(specifier) } catch (error) { resolved[specifier] = `unresolved: ${error.code}` }',
    '}',
    'process.stdout.write(JSON.stringify(resolved))',
  ].join('\n')
  const result = spawnSync(
    process.execPath,
    [...conditions.map((condition) => `--conditions=${condition}`), '-e', script, JSON.stringify(specifiers)],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  )
  expect(result.stderr).toBe('')
  return JSON.parse(result.stdout) as Record<string, string>
}

// Complete inventory of pre-move @open-mercato/core/modules/inbox_ops source paths (excluding tests/i18n/snapshots).
const REQUIRED_LEGACY_MODULE_FILES = [
  'acl.ts',
  'ai-tools.ts',
  'api/emails/[id]/reprocess/route.ts',
  'api/emails/[id]/route.ts',
  'api/emails/response.ts',
  'api/emails/route.ts',
  'api/extract/route.ts',
  'api/proposals/[id]/accept-all/route.ts',
  'api/proposals/[id]/actions/[actionId]/accept/route.ts',
  'api/proposals/[id]/actions/[actionId]/complete/route.ts',
  'api/proposals/[id]/actions/[actionId]/reject/route.ts',
  'api/proposals/[id]/actions/[actionId]/route.ts',
  'api/proposals/[id]/categorize/route.ts',
  'api/proposals/[id]/reject/route.ts',
  'api/proposals/[id]/replies/[replyId]/send/route.ts',
  'api/proposals/[id]/route.ts',
  'api/proposals/[id]/translate/route.ts',
  'api/proposals/counts/route.ts',
  'api/proposals/route.ts',
  'api/routeHelpers.ts',
  'api/settings/route.ts',
  'api/webhook/inbound.ts',
  'backend/inbox-ops/log/page.meta.ts',
  'backend/inbox-ops/log/page.tsx',
  'backend/inbox-ops/page.meta.ts',
  'backend/inbox-ops/page.tsx',
  'backend/inbox-ops/proposals/[id]/page.meta.ts',
  'backend/inbox-ops/proposals/[id]/page.tsx',
  'backend/inbox-ops/settings/page.meta.ts',
  'backend/inbox-ops/settings/page.tsx',
  'ce.ts',
  'components/messages/InboxEmailContent.tsx',
  'components/messages/InboxEmailPreview.tsx',
  'components/proposals/ActionCard.tsx',
  'components/proposals/CategoryBadge.tsx',
  'components/proposals/EditActionDialog.tsx',
  'components/proposals/ReplyReview.tsx',
  'components/proposals/types.ts',
  'components/proposals/useExecutionMessage.ts',
  'data-exit.ts',
  'data/entities.ts',
  'data/extensions.ts',
  'data/validators.ts',
  'di.ts',
  'encryption.ts',
  'events.ts',
  'index.ts',
  'lib/actionEligibility.ts',
  'lib/cache.ts',
  'lib/catalogLookup.ts',
  'lib/constants.ts',
  'lib/contactMatcher.ts',
  'lib/contactValidation.ts',
  'lib/emailParser.ts',
  'lib/ensure-settings.ts',
  'lib/eventBus.ts',
  'lib/executionEngine.ts',
  'lib/executionHelpers.ts',
  'lib/extractionDispatch.ts',
  'lib/extractionLimits.ts',
  'lib/extractionPrompt.ts',
  'lib/extractionRecoverySchedule.ts',
  'lib/htmlToPlainText.ts',
  'lib/inbox-actions-generated.d.ts',
  'lib/llmProvider.ts',
  'lib/messageObjectPreviews.ts',
  'lib/messagesIntegration.ts',
  'lib/payloadEnrichment.ts',
  'lib/priceValidator.ts',
  'lib/privacy.ts',
  'lib/productMatching.ts',
  'lib/productProposals.ts',
  'lib/rateLimiter.ts',
  'lib/recordLinks.ts',
  'lib/retention.ts',
  'lib/revalidateOrder.ts',
  'lib/translationProvider.ts',
  'lib/tryResolve.ts',
  'lib/validation.ts',
  'message-objects.client.ts',
  'message-objects.ts',
  'message-types.ts',
  'migrations/Migration20260216151619.ts',
  'migrations/Migration20260221021831.ts',
  'migrations/Migration20260303173020.ts',
  'migrations/Migration20260303173215.ts',
  'migrations/Migration20260607205834.ts',
  'migrations/Migration20261214234500_inbox_ops_retention_indexes.ts',
  'notifications.client.ts',
  'notifications.ts',
  'privacy.ts',
  'search.ts',
  'setup.ts',
  'subscribers/executionAuditor.ts',
  'subscribers/extractionWorker.ts',
  'subscribers/proposalNotifier.ts',
  'subscribers/search-reindex-proposal-created.ts',
  'upgrades.ts',
  'upgrades/0.11.0-register-extraction-recovery.ts',
  'widgets/notifications/ProposalCreatedRenderer.tsx',
  'workers/recover-extraction.ts',
  'workers/retention-prune.ts',
] as const

const REQUIRED_LOCALE_FILES = ['de.json', 'en.json', 'es.json', 'ko.json', 'pl.json'] as const
const REQUIRED_SNAPSHOT_FILES = ['.snapshot-open-mercato.json', '.snapshot-openmercato.json'] as const

const RUNTIME_MODULE_FILES = REQUIRED_LEGACY_MODULE_FILES.filter((file) => !file.endsWith('.d.ts'))

function toLegacySpecifier(relPath: string): string {
  const withoutExt = relPath.replace(/\.(tsx?|d\.ts)$/, '')
  return withoutExt === 'index'
    ? '@open-mercato/core/modules/inbox_ops'
    : `@open-mercato/core/modules/inbox_ops/${withoutExt}`
}

function toNewSpecifier(relPath: string): string {
  const withoutExt = relPath.replace(/\.tsx?$/, '')
  return `@open-mercato/inbox-ops/modules/inbox_ops/${withoutExt}`
}

const IDENTITY_SUBPATHS = [
  'lib/actionEligibility',
  'lib/extractionDispatch',
  'lib/extractionLimits',
  'lib/extractionRecoverySchedule',
  'lib/productMatching',
  'lib/productProposals',
  'lib/revalidateOrder',
  'upgrades',
  'upgrades/0.11.0-register-extraction-recovery',
  'workers/recover-extraction',
  'data/entities',
  'data/validators',
  'events',
] as const

describe('moved inbox_ops module keeps its deprecated @open-mercato/core import paths', () => {
  it('provides a deprecated compat shim for every legacy inbox_ops source file', () => {
    const actualShimFiles = walkFiles(compatRoot).map((file) => relative(compatRoot, file).split(sep).join('/')).sort()
    expect(actualShimFiles).toEqual([...REQUIRED_LEGACY_MODULE_FILES].sort())

    for (const relPath of REQUIRED_LEGACY_MODULE_FILES) {
      const shimPath = join(compatRoot, relPath)
      const targetPath = join(inboxOpsRoot, relPath)
      expect(existsSync(shimPath)).toBe(true)
      expect(existsSync(targetPath)).toBe(true)

      const shim = readFileSync(shimPath, 'utf8')
      const target = readFileSync(targetPath, 'utf8')
      const newSpecifier = toNewSpecifier(relPath)

      expect(shim).toContain('@deprecated')
      expect(shim).toContain('earliest-removal=')

      if (relPath.endsWith('.d.ts')) {
        expect(shim).toContain(`import '${newSpecifier}'`)
        continue
      }

      const targetHasDefault = /^\s*export\s+default\b|\bas\s+default\b|export\s*\{\s*default\b/m.test(target)
      const targetUseClient = /^\s*['"]use client['"]/.test(target)
      const targetUseServer = /^\s*['"]use server['"]/.test(target)

      expect(shim.includes(`export { default } from '${newSpecifier}'`)).toBe(targetHasDefault)
      expect(shim.startsWith("'use client'")).toBe(targetUseClient)
      expect(shim.startsWith("'use server'")).toBe(targetUseServer)

      const hasNamedExports = /^\s*export\s+(?:async\s+)?(?:function|const|let|var|class|interface|type|enum|\{|\*)/m.test(target)
      if (hasNamedExports) {
        expect(shim).toContain(`export * from '${newSpecifier}'`)
      }
    }
  })

  it('resolves every legacy inbox_ops specifier through the core export map (sources and built dist)', () => {
    const moduleSpecifiers = RUNTIME_MODULE_FILES.map(toLegacySpecifier)
    // Node's exports array does not fall back on ENOENT, so .tsx source entries resolve with
    // explicit `.tsx` under Node `--conditions=@open-mercato/source`, while TypeScript/bundlers resolve both
    // extensionless and built `dist/*.js` resolves extensionless for all .ts and .tsx modules.
    const sourceSpecifiers = RUNTIME_MODULE_FILES.map((relPath) => (
      relPath.endsWith('.tsx') ? `${toLegacySpecifier(relPath)}.tsx` : toLegacySpecifier(relPath)
    ))
    const localeSpecifiers = REQUIRED_LOCALE_FILES.map((f) => `@open-mercato/core/modules/inbox_ops/i18n/${f}`)
    const snapshotSpecifiers = REQUIRED_SNAPSHOT_FILES.map((f) => `@open-mercato/core/modules/inbox_ops/migrations/${f}`)

    const resolvedSources = resolveFromCore([...sourceSpecifiers, ...localeSpecifiers, ...snapshotSpecifiers], ['@open-mercato/source'])
    for (let i = 0; i < RUNTIME_MODULE_FILES.length; i += 1) {
      expect(resolvedSources[sourceSpecifiers[i]]).toBe(join(compatRoot, RUNTIME_MODULE_FILES[i]))
    }
    for (const locale of REQUIRED_LOCALE_FILES) {
      expect(resolvedSources[`@open-mercato/core/modules/inbox_ops/i18n/${locale}`]).toBe(join(compatLocalesRoot, locale))
    }
    for (const snapshot of REQUIRED_SNAPSHOT_FILES) {
      expect(resolvedSources[`@open-mercato/core/modules/inbox_ops/migrations/${snapshot}`]).toBe(join(compatSnapshotsRoot, snapshot))
    }

    const resolvedDefaultJson = resolveFromCore([...localeSpecifiers, ...snapshotSpecifiers], [])
    for (const locale of REQUIRED_LOCALE_FILES) {
      expect(resolvedDefaultJson[`@open-mercato/core/modules/inbox_ops/i18n/${locale}`]).toBe(join(compatLocalesRoot, locale))
    }
    for (const snapshot of REQUIRED_SNAPSHOT_FILES) {
      expect(resolvedDefaultJson[`@open-mercato/core/modules/inbox_ops/migrations/${snapshot}`]).toBe(join(compatSnapshotsRoot, snapshot))
    }

    // When dist has been built, verify packed/default Node resolution hits dist/compat/modules/inbox_ops/*.js
    const distCompatIndex = join(coreRoot, 'dist/compat/modules/inbox_ops/index.js')
    if (existsSync(distCompatIndex)) {
      const resolvedDefaultModules = resolveFromCore(moduleSpecifiers, [])
      for (const relPath of RUNTIME_MODULE_FILES) {
        const specifier = toLegacySpecifier(relPath)
        const expectedDist = join(coreRoot, 'dist/compat/modules/inbox_ops', relPath.replace(/\.tsx?$/, '.js'))
        expect(existsSync(expectedDist)).toBe(true)
        expect(resolvedDefaultModules[specifier]).toBe(expectedDist)
      }
    }
  })

  it.each(IDENTITY_SUBPATHS)('re-exports the same runtime values for inbox_ops/%s', async (subpath) => {
    const legacy: Record<string, unknown> = await import(`@open-mercato/core/modules/inbox_ops/${subpath}`)
    const moved: Record<string, unknown> = await import(`@open-mercato/inbox-ops/modules/inbox_ops/${subpath}`)
    const movedKeys = Object.keys(moved).filter((key) => key !== '__esModule').sort()
    expect(movedKeys.length).toBeGreaterThan(0)
    expect(Object.keys(legacy).filter((key) => key !== '__esModule').sort()).toEqual(movedKeys)
    for (const key of movedKeys) {
      expect(legacy[key]).toBe(moved[key])
    }
  })

  it('keeps byte-identical copies of every moved inbox_ops locale file and migration snapshot', () => {
    for (const locale of REQUIRED_LOCALE_FILES) {
      expect(readFileSync(join(compatLocalesRoot, locale))).toEqual(
        readFileSync(join(inboxOpsRoot, 'i18n', locale)),
      )
    }
    for (const snapshot of REQUIRED_SNAPSHOT_FILES) {
      expect(readFileSync(join(compatSnapshotsRoot, snapshot))).toEqual(
        readFileSync(join(inboxOpsRoot, 'migrations', snapshot)),
      )
    }
  })

  it('declares explicit core exports for inbox_ops before generic wildcards and marks @open-mercato/inbox-ops as an optional peer', () => {
    const keys = Object.keys(corePackageJson.exports)
    const firstWildcard = keys.indexOf('./*.ts')
    expect(keys.indexOf('./modules/inbox_ops')).toBeGreaterThanOrEqual(0)
    expect(keys.indexOf('./modules/inbox_ops')).toBeLessThan(firstWildcard)
    expect(keys.indexOf('./modules/inbox_ops/*')).toBeLessThan(firstWildcard)
    expect(keys.indexOf('./modules/inbox_ops/i18n/*.json')).toBeLessThan(firstWildcard)
    expect(keys.indexOf('./modules/inbox_ops/migrations/*.json')).toBeLessThan(firstWildcard)
    expect(corePackageJson.peerDependencies['@open-mercato/inbox-ops']).toBe('workspace:*')
    expect(corePackageJson.peerDependenciesMeta['@open-mercato/inbox-ops']).toEqual({ optional: true })
  })
})

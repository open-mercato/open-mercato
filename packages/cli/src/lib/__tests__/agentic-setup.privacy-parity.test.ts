import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  collectPrivateEnterpriseModuleIds,
  filterIncomingContributionsMarkdown,
  filterModuleFactsForPublicScaffold,
  isPrivateEnterpriseModuleFact,
  isPrivateEnterprisePackage,
  removeSectionFromModuleIndexMarkdown,
  selectModuleFactSheets,
  shouldIncludeEnterpriseModuleFacts,
} from '../agentic-setup'

const REPO_ROOT = path.resolve(__dirname, '../../../../..')
const CLI_DIR = path.join(REPO_ROOT, 'packages', 'cli')
const CLI_AGENTIC_INIT_JS = path.join(CLI_DIR, 'dist', 'lib', 'agentic-init.js')
const CLI_DIST_GUIDES_DIR = path.join(CLI_DIR, 'dist', 'agentic', 'guides')
const CREATE_APP_AGENTIC_DIR = path.join(REPO_ROOT, 'packages', 'create-app', 'agentic')

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf8')
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

function listFilesRecursive(dir: string, root: string = dir): string[] {
  if (!fs.existsSync(dir)) return []
  const files: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...listFilesRecursive(absolute, root))
    } else if (entry.isFile()) {
      files.push(path.relative(root, absolute).replace(/\\/g, '/'))
    }
  }
  return files.sort((left, right) => left.localeCompare(right))
}

function runAgenticInitCli(
  args: string[],
  cwd: string,
  envOverrides: Record<string, string | undefined> = {},
): string {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FORCE_COLOR: '0',
    NODE_NO_WARNINGS: '1',
    OM_SKIP_EXTERNAL_SKILLS: '1',
  }
  delete env.OM_ENABLE_ENTERPRISE_MODULES
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  const moduleUrl = pathToFileURL(CLI_AGENTIC_INIT_JS).href
  const script = [
    `import { runAgenticInit } from ${JSON.stringify(moduleUrl)};`,
    'const code = await runAgenticInit(process.argv.slice(1));',
    'process.exit(code);',
  ].join(' ')
  return execFileSync(process.execPath, ['--input-type=module', '-e', script, '--', ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  })
}

function assertManifestHashesMatchDisk(
  appDir: string,
  expectedPaths: string[],
  skippedPaths: ReadonlySet<string> = new Set(),
): Map<string, string> {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(appDir, '.ai', 'harness', 'manifest.json'), 'utf8'),
  ) as { files: Array<{ path: string; sha256: string }> }
  const byPath = new Map(manifest.files.map((entry) => [entry.path, entry.sha256]))

  for (const required of expectedPaths) {
    expect(byPath.has(required)).toBe(true)
    if (!skippedPaths.has(required)) {
      expect(byPath.get(required)).toBe(sha256File(path.join(appDir, required)))
    }
  }
  return byPath
}

describe('CLI agentic-setup Enterprise filtering helpers', () => {
  it('classifies private Enterprise packages and module facts accurately', () => {
    expect(isPrivateEnterprisePackage('@open-mercato/enterprise')).toBe(true)
    expect(isPrivateEnterprisePackage('@open-mercato/enterprise-backup-storage-gcs')).toBe(true)
    expect(isPrivateEnterprisePackage('@open-mercato/core')).toBe(false)
    expect(isPrivateEnterprisePackage(null)).toBe(false)

    expect(isPrivateEnterpriseModuleFact({ sourcePackage: '@open-mercato/enterprise' })).toBe(true)
    expect(isPrivateEnterpriseModuleFact({
      sourceRoot: 'node_modules/@open-mercato/enterprise-queue-sqs/src/modules/sqs',
    })).toBe(true)
    expect(isPrivateEnterpriseModuleFact({
      sourcePackage: '@open-mercato/core',
      sourceRoot: 'node_modules/@open-mercato/core/src/modules/customers',
    })).toBe(false)
  })

  it('detects Enterprise mode from OM_ENABLE_ENTERPRISE_MODULES or static src/modules.ts registration', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-agentic-ent-flag-'))
    try {
      const publicApp = path.join(tmpRoot, 'public')
      writeFile(
        path.join(publicApp, 'src', 'modules.ts'),
        "export const enabledModules = [{ id: 'customers', from: '@open-mercato/core' }]\n",
      )
      expect(shouldIncludeEnterpriseModuleFacts(publicApp, {})).toBe(false)
      expect(shouldIncludeEnterpriseModuleFacts(publicApp, { OM_ENABLE_ENTERPRISE_MODULES: 'true' })).toBe(true)
      expect(shouldIncludeEnterpriseModuleFacts(publicApp, { OM_ENABLE_ENTERPRISE_MODULES: '1' })).toBe(true)
      expect(shouldIncludeEnterpriseModuleFacts(publicApp, { OM_ENABLE_ENTERPRISE_MODULES: 'false' })).toBe(false)

      const staticEnterpriseApp = path.join(tmpRoot, 'static-enterprise')
      writeFile(
        path.join(staticEnterpriseApp, 'src', 'modules.ts'),
        "export const enabledModules = [{ id: 'data_exit', from: '@open-mercato/enterprise' }]\n",
      )
      expect(shouldIncludeEnterpriseModuleFacts(staticEnterpriseApp, {})).toBe(true)

      const staticEnterpriseSubpkgApp = path.join(tmpRoot, 'static-enterprise-subpkg')
      writeFile(
        path.join(staticEnterpriseSubpkgApp, 'src', 'modules.ts'),
        "export const enabledModules = [{ id: 'custom_ent', from: '@open-mercato/enterprise-ocr-provider-x' }]\n",
      )
      expect(shouldIncludeEnterpriseModuleFacts(staticEnterpriseSubpkgApp, {})).toBe(true)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('filters Enterprise modules, incoming JSON rows, incoming markdown rows, and index counts deterministically', () => {
    const filtered = filterModuleFactsForPublicScaffold({
      customers: {
        sourcePackage: '@open-mercato/core',
        sourceRoot: 'node_modules/@open-mercato/core/src/modules/customers',
        extensionSurfaces: {
          incoming: [
            {
              contributorModuleId: 'sales',
              source: { sourcePath: 'node_modules/@open-mercato/core/src/modules/sales/sub.ts' },
            },
            {
              contributorModuleId: 'data_exit',
              source: { sourcePath: 'node_modules/@open-mercato/enterprise/src/modules/data_exit/sub.ts' },
            },
          ],
        },
      },
      data_exit: {
        sourcePackage: '@open-mercato/enterprise',
        sourceRoot: 'node_modules/@open-mercato/enterprise/src/modules/data_exit',
      },
      custom_ent: {
        sourcePackage: '@open-mercato/enterprise-backup-storage-gcs',
        sourceRoot: 'node_modules/@open-mercato/enterprise-backup-storage-gcs/src/modules/custom_ent',
      },
    })

    expect(Object.keys(filtered)).toEqual(['customers'])
    const customers = filtered.customers as { extensionSurfaces: { incoming: Array<{ contributorModuleId: string }> } }
    expect(customers.extensionSurfaces.incoming.map((entry) => entry.contributorModuleId)).toEqual(['sales'])

    const enterpriseOnlyMd = [
      '# audit_logs — Incoming installed contributions',
      '',
      '| Contributor | Kind | Source |',
      '|---|---|---|',
      '| agent_orchestrator | data-table | [x](../../../../node_modules/@open-mercato/enterprise/src/modules/agent_orchestrator/widgets/injection-table.ts) |',
      '',
      '<!-- end module facts section: audit_logs/incoming-installed-contributions -->',
    ].join('\n')
    expect(filterIncomingContributionsMarkdown(enterpriseOnlyMd, new Set(['agent_orchestrator']))).toBeNull()

    const mixedMd = [
      '# auth — Incoming installed contributions',
      '',
      '| Contributor | Kind | Source |',
      '|---|---|---|',
      '| api_keys | menu | [a](../../../../node_modules/@open-mercato/core/src/modules/api_keys/menu.ts) |',
      '| security | widget | [s](../../../../node_modules/@open-mercato/enterprise/src/modules/security/widget.ts) |',
      '',
      '<!-- end module facts section: auth/incoming-installed-contributions -->',
    ].join('\n')
    const filteredMixed = filterIncomingContributionsMarkdown(mixedMd, new Set(['security']))
    expect(filteredMixed).toContain('| api_keys |')
    expect(filteredMixed).not.toContain('| security |')

    const updatedIndex = removeSectionFromModuleIndexMarkdown(
      [
        '- [Entities](entities.md) — ~1 KB',
        '- [Incoming installed contributions](incoming-installed-contributions.md) — ~2 KB',
        '<!-- end module facts: audit_logs — 2 sections -->',
      ].join('\n'),
      'incoming-installed-contributions.md',
    )
    expect(updatedIndex).not.toContain('incoming-installed-contributions.md')
    expect(updatedIndex).toContain('<!-- end module facts: audit_logs — 1 section -->')
  })
})

describe('CLI dist/agentic build outputs, agentic:init, and --update-harness parity', () => {
  const hasBuiltCli = fs.existsSync(CLI_AGENTIC_INIT_JS) && fs.existsSync(path.join(CLI_DIST_GUIDES_DIR, 'module-facts.v2.json'))
  const maybeIt = hasBuiltCli ? it : it.skip

  maybeIt('keeps CLI build reference outputs and standalone guide discovery free of private Enterprise internals', () => {
    const guideFiles = fs.readdirSync(CLI_DIST_GUIDES_DIR)
    expect(guideFiles.some((name) => name.startsWith('enterprise.') || name.startsWith('enterprise-'))).toBe(false)

    const referenceJsonRaw = fs.readFileSync(path.join(CLI_DIST_GUIDES_DIR, 'reference-module-facts.json'), 'utf8')
    expect(referenceJsonRaw).not.toContain('@open-mercato/enterprise')
    const referenceJson = JSON.parse(referenceJsonRaw) as {
      example: { facts: { privacy?: { dataClasses: Array<{ id: string }> } } }
    }
    expect(referenceJson.example.facts.privacy?.dataClasses.map((c) => c.id)).toEqual([
      'example.customer_priorities',
      'example.todo_bulk_operations',
    ])

    const examplePrivacyMd = fs.readFileSync(
      path.join(CLI_DIST_GUIDES_DIR, 'reference-modules', 'example', 'privacy.md'),
      'utf8',
    )
    expect(examplePrivacyMd).toContain('supportedEraseModes=anonymize, hard_delete')
    expect(examplePrivacyMd).toContain('identifierKinds=person_id')
    expect(examplePrivacyMd).toContain('reason=Reference demo catalog items without subject identifiers or personal data.')
    expect(examplePrivacyMd).not.toContain('@open-mercato/enterprise')
  })

  maybeIt('filters private Enterprise facts on public agentic:init while preserving v1/v2 contracts, privacy metadata, and exact manifest hashes', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-agentic-public-parity-'))
    try {
      const appDir = path.join(tmpRoot, 'public-app')
      writeFile(
        path.join(appDir, 'src', 'modules.ts'),
        [
          'export const enabledModules = [',
          "  { id: 'auth', from: '@open-mercato/core' },",
          "  { id: 'audit_logs', from: '@open-mercato/core' },",
          "  { id: 'customers', from: '@open-mercato/core' },",
          ']',
          '',
        ].join('\n'),
      )

      runAgenticInitCli(['--tool=codex'], appDir)

      const enterpriseIds = collectPrivateEnterpriseModuleIds(CLI_DIST_GUIDES_DIR)
      expect(enterpriseIds.size).toBeGreaterThan(0)
      expect(enterpriseIds.has('data_exit')).toBe(true)
      expect(enterpriseIds.has('privacy')).toBe(true)
      expect(enterpriseIds.has('security')).toBe(true)

      for (const fileName of ['module-facts.json', 'module-facts.v2.json'] as const) {
        const raw = fs.readFileSync(path.join(appDir, '.ai', 'guides', fileName), 'utf8')
        expect(raw).not.toContain('@open-mercato/enterprise')
        const parsed = JSON.parse(raw) as Record<string, {
          privacy?: { dataClasses: Array<{ id: string }> }
          ownedContracts?: { privacy?: Array<{ id: string; metadata?: Record<string, unknown> }> }
        }>
        expect(parsed.customers?.privacy?.dataClasses.map((dataClass) => dataClass.id)).toEqual([
          'customers.email_thread_summaries',
          'customers.people',
        ])
        expect(parsed.customers?.ownedContracts?.privacy).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: 'customers.people',
              metadata: expect.objectContaining({
                supportedEraseModes: ['anonymize', 'hard_delete'],
                identifierKinds: ['email', 'person_id', 'phone', 'tax_id'],
              }),
            }),
            expect.objectContaining({
              id: 'exempt:customer_companies',
              metadata: expect.objectContaining({
                reason: 'Company entities; not a natural person',
              }),
            }),
          ]),
        )
        for (const enterpriseId of enterpriseIds) {
          expect(Object.hasOwn(parsed, enterpriseId)).toBe(false)
        }
      }

      // Per-module sheets must exclude Enterprise modules and strip Enterprise incoming rows.
      const modulesDir = path.join(appDir, '.ai', 'guides', 'modules')
      expect(fs.readdirSync(modulesDir).sort()).toEqual(['audit_logs', 'auth', 'customers'])
      for (const rel of listFilesRecursive(modulesDir)) {
        const text = fs.readFileSync(path.join(modulesDir, rel), 'utf8')
        expect(text).not.toContain('@open-mercato/enterprise')
      }

      // audit_logs only had Enterprise incoming contributions -> file omitted and index updated.
      expect(fs.existsSync(path.join(modulesDir, 'audit_logs', 'incoming-installed-contributions.md'))).toBe(false)
      const auditIndex = fs.readFileSync(path.join(modulesDir, 'audit_logs', 'index.md'), 'utf8')
      expect(auditIndex).not.toContain('incoming-installed-contributions.md')

      // auth retains public incoming rows and strips Enterprise rows.
      const authIncoming = fs.readFileSync(path.join(modulesDir, 'auth', 'incoming-installed-contributions.md'), 'utf8')
      expect(authIncoming).toContain('| api_keys |')
      expect(authIncoming).not.toContain('| security |')
      expect(authIncoming).not.toContain('| sso |')

      // customers/privacy.md and audit_logs/privacy.md include full owned metadata.
      const customersPrivacy = fs.readFileSync(path.join(modulesDir, 'customers', 'privacy.md'), 'utf8')
      expect(customersPrivacy).toContain('supportedEraseModes=anonymize, hard_delete')
      expect(customersPrivacy).toContain('identifierKinds=email, person_id, phone, tax_id')
      expect(customersPrivacy).toContain('reason=Company entities; not a natural person')

      const auditPrivacy = fs.readFileSync(path.join(modulesDir, 'audit_logs', 'privacy.md'), 'utf8')
      expect(auditPrivacy).toContain('retentionSetting=audit_logs.retention.actionLogDays')

      // Static privacy guide matches create-app source and contains no Enterprise internals.
      const privacyGuide = fs.readFileSync(path.join(appDir, '.ai', 'guides', 'privacy.md'), 'utf8')
      expect(privacyGuide).toBe(fs.readFileSync(path.join(CREATE_APP_AGENTIC_DIR, 'guides', 'privacy.md'), 'utf8'))
      expect(privacyGuide).not.toContain('@open-mercato/enterprise')

      // Manifest hashes match every written file and omit retired sections.
      const manifestByPath = assertManifestHashesMatchDisk(appDir, [
        'AGENTS.md',
        '.ai/guides/privacy.md',
        '.ai/guides/module-facts.json',
        '.ai/guides/module-facts.v2.json',
        '.ai/guides/modules/customers/privacy.md',
        '.ai/guides/modules/audit_logs/privacy.md',
        '.ai/guides/modules/audit_logs/index.md',
        '.ai/guides/modules/auth/incoming-installed-contributions.md',
        '.ai/guides/reference-modules/example/privacy.md',
      ])
      expect(manifestByPath.has('.ai/guides/modules/audit_logs/incoming-installed-contributions.md')).toBe(false)

      // Degraded fallback (missing src/modules.ts) must still exclude private Enterprise modules.
      const degradedDir = path.join(tmpRoot, 'degraded-public')
      fs.mkdirSync(degradedDir, { recursive: true })
      const degradedSelected = selectModuleFactSheets(degradedDir, path.join(CLI_DIST_GUIDES_DIR, 'modules'), {})
      expect(degradedSelected.length).toBeGreaterThan(0)
      for (const enterpriseId of enterpriseIds) {
        expect(degradedSelected).not.toContain(enterpriseId)
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  maybeIt('preserves Enterprise module facts, v1/v2 compatibility, and hashes on Enterprise agentic:init', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-agentic-enterprise-parity-'))
    try {
      const appDir = path.join(tmpRoot, 'enterprise-app')
      writeFile(
        path.join(appDir, 'src', 'modules.ts'),
        [
          'export const enabledModules = [',
          "  { id: 'audit_logs', from: '@open-mercato/core' },",
          "  { id: 'customers', from: '@open-mercato/core' },",
          "  { id: 'data_exit', from: '@open-mercato/enterprise' },",
          ']',
          '',
        ].join('\n'),
      )

      runAgenticInitCli(['--tool=codex'], appDir, { OM_ENABLE_ENTERPRISE_MODULES: 'true' })

      const v1 = JSON.parse(fs.readFileSync(path.join(appDir, '.ai', 'guides', 'module-facts.json'), 'utf8'))
      const v2 = JSON.parse(fs.readFileSync(path.join(appDir, '.ai', 'guides', 'module-facts.v2.json'), 'utf8'))

      expect(v1.data_exit).toBeDefined()
      expect(v2.data_exit).toBeDefined()
      expect(v1.privacy).toBeDefined()
      expect(v2.privacy).toBeDefined()
      expect(v2.data_exit.privacy).toBeDefined()

      const v1SecurityOverride = v1.security.extensionSurfaces.contributions.find(
        (entry: { id: string }) => entry.id.includes('section:auth.login.form'),
      )
      const v2SecurityOverride = v2.security.extensionSurfaces.contributions.find(
        (entry: { id: string }) => entry.id.includes('section:auth.login.form'),
      )
      expect(v1SecurityOverride.details.mode).toBe('replace')
      expect(v2SecurityOverride.details.mode).toBe('wrapper')

      expect(fs.existsSync(path.join(appDir, '.ai', 'guides', 'modules', 'data_exit', 'index.md'))).toBe(true)
      expect(fs.existsSync(path.join(appDir, '.ai', 'guides', 'modules', 'data_exit', 'privacy.md'))).toBe(true)
      expect(
        fs.existsSync(path.join(appDir, '.ai', 'guides', 'modules', 'audit_logs', 'incoming-installed-contributions.md')),
      ).toBe(true)

      assertManifestHashesMatchDisk(appDir, [
        '.ai/guides/module-facts.json',
        '.ai/guides/module-facts.v2.json',
        '.ai/guides/modules/data_exit/index.md',
        '.ai/guides/modules/data_exit/privacy.md',
        '.ai/guides/modules/audit_logs/incoming-installed-contributions.md',
        '.ai/guides/reference-modules/example/privacy.md',
      ])

      // Static Enterprise registration in src/modules.ts must also preserve Enterprise facts on --update-harness
      // even when OM_ENABLE_ENTERPRISE_MODULES is unset in the shell environment.
      runAgenticInitCli(['--tool=codex', '--update-harness'], appDir)
      const v2AfterUpdate = JSON.parse(
        fs.readFileSync(path.join(appDir, '.ai', 'guides', 'module-facts.v2.json'), 'utf8'),
      )
      expect(v2AfterUpdate.data_exit).toBeDefined()
      expect(v2AfterUpdate.privacy).toBeDefined()
      expect(fs.existsSync(path.join(appDir, '.ai', 'guides', 'modules', 'data_exit', 'privacy.md'))).toBe(true)
      assertManifestHashesMatchDisk(appDir, [
        '.ai/guides/module-facts.json',
        '.ai/guides/module-facts.v2.json',
        '.ai/guides/modules/data_exit/privacy.md',
        '.ai/guides/modules/audit_logs/incoming-installed-contributions.md',
      ])
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  maybeIt('upgrades an older public harness via --update-harness: refreshes privacy guides, retires leaked Enterprise files, and preserves local edits', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-agentic-upgrade-parity-'))
    try {
      const appDir = path.join(tmpRoot, 'upgraded-public-app')
      writeFile(
        path.join(appDir, 'src', 'modules.ts'),
        [
          'export const enabledModules = [',
          "  { id: 'audit_logs', from: '@open-mercato/core' },",
          "  { id: 'customers', from: '@open-mercato/core' },",
          ']',
          '',
        ].join('\n'),
      )

      // Seed a legacy pre-filtering harness state owned by an older manifest:
      // - old 5-line privacy stub
      // - old unfiltered v1/v2 module-facts containing data_exit
      // - old audit_logs/incoming-installed-contributions.md (Enterprise-only)
      // - user-customized AGENTS.md
      const oldAgentsGenerated = '# Old generated AGENTS.md\n'
      const userEditedAgents = '# Custom user AGENTS.md\n'
      const oldPrivacyGuide = '# Privacy stub\n'
      const oldUnfilteredFacts = `${JSON.stringify({
        customers: { sourcePackage: '@open-mercato/core' },
        data_exit: { sourcePackage: '@open-mercato/enterprise' },
      }, null, 2)}\n`
      const oldAuditIncoming = '| Contributor | Kind | Source |\n|---|---|---|\n| agent_orchestrator | data-table | x |\n'

      writeFile(path.join(appDir, 'AGENTS.md'), userEditedAgents)
      writeFile(path.join(appDir, '.ai', 'guides', 'privacy.md'), oldPrivacyGuide)
      writeFile(path.join(appDir, '.ai', 'guides', 'module-facts.json'), oldUnfilteredFacts)
      writeFile(path.join(appDir, '.ai', 'guides', 'module-facts.v2.json'), oldUnfilteredFacts)
      writeFile(
        path.join(appDir, '.ai', 'guides', 'modules', 'audit_logs', 'incoming-installed-contributions.md'),
        oldAuditIncoming,
      )
      writeFile(
        path.join(appDir, '.ai', 'harness', 'manifest.json'),
        `${JSON.stringify({
          version: 1,
          generator: 'open-mercato-agentic@0.0.0-old',
          files: [
            {
              path: 'AGENTS.md',
              sha256: createHash('sha256').update(oldAgentsGenerated).digest('hex'),
              source: 'generated',
              userEditable: true,
            },
            {
              path: '.ai/guides/privacy.md',
              sha256: createHash('sha256').update(oldPrivacyGuide).digest('hex'),
              source: 'generated',
              userEditable: false,
            },
            {
              path: '.ai/guides/module-facts.json',
              sha256: createHash('sha256').update(oldUnfilteredFacts).digest('hex'),
              source: 'generated',
              userEditable: false,
            },
            {
              path: '.ai/guides/module-facts.v2.json',
              sha256: createHash('sha256').update(oldUnfilteredFacts).digest('hex'),
              source: 'generated',
              userEditable: false,
            },
            {
              path: '.ai/guides/modules/audit_logs/incoming-installed-contributions.md',
              sha256: createHash('sha256').update(oldAuditIncoming).digest('hex'),
              source: 'generated',
              userEditable: false,
            },
          ],
        }, null, 2)}\n`,
      )

      runAgenticInitCli(['--tool=codex', '--update-harness'], appDir)

      // Locally edited AGENTS.md is preserved and candidate written to AGENTS.md.incoming.
      expect(fs.readFileSync(path.join(appDir, 'AGENTS.md'), 'utf8')).toBe(userEditedAgents)
      const incomingAgents = fs.readFileSync(path.join(appDir, 'AGENTS.md.incoming'), 'utf8')
      expect(incomingAgents).toContain('privacy.ts')

      // Unmodified owned privacy guide and filtered v1/v2 sidecars are refreshed in place.
      const updatedPrivacyGuide = fs.readFileSync(path.join(appDir, '.ai', 'guides', 'privacy.md'), 'utf8')
      expect(updatedPrivacyGuide).toContain('PrivacyModuleDeclaration')
      expect(updatedPrivacyGuide).not.toContain('@open-mercato/enterprise')

      for (const fileName of ['module-facts.json', 'module-facts.v2.json'] as const) {
        const raw = fs.readFileSync(path.join(appDir, '.ai', 'guides', fileName), 'utf8')
        expect(raw).not.toContain('@open-mercato/enterprise')
        const parsed = JSON.parse(raw) as Record<string, unknown>
        expect(Object.hasOwn(parsed, 'data_exit')).toBe(false)
        expect(Object.hasOwn(parsed, 'customers')).toBe(true)
      }

      // Retired unmodified Enterprise-only incoming section is cleanly removed.
      expect(
        fs.existsSync(path.join(appDir, '.ai', 'guides', 'modules', 'audit_logs', 'incoming-installed-contributions.md')),
      ).toBe(false)

      // Manifest hashes match all updated owned files (skipping user-modified AGENTS.md).
      const manifestByPath = assertManifestHashesMatchDisk(
        appDir,
        [
          '.ai/guides/privacy.md',
          '.ai/guides/module-facts.json',
          '.ai/guides/module-facts.v2.json',
          '.ai/guides/modules/customers/privacy.md',
          '.ai/guides/modules/audit_logs/index.md',
          '.ai/guides/reference-modules/example/privacy.md',
        ],
        new Set(['AGENTS.md']),
      )
      expect(manifestByPath.has('.ai/guides/modules/audit_logs/incoming-installed-contributions.md')).toBe(false)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})

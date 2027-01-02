import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Project, SyntaxKind } from 'ts-morph'
import type { AgenticConfig } from '../wizard.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
// In the bundled output (dist/index.js), __dirname is dist/.
// agentic/ is copied to dist/agentic/ by build.mjs.
const bundledAgenticRoot = join(__dirname, 'agentic')
const AGENTIC_ROOT = existsSync(bundledAgenticRoot)
  ? bundledAgenticRoot
  : join(__dirname, '..', '..', '..', 'agentic')
const AGENTIC_DIR = join(AGENTIC_ROOT, 'shared')
const GUIDES_DIR = join(AGENTIC_ROOT, 'guides')

function resolvePlaceholders(content: string, config: AgenticConfig): string {
  return content.replace(/\{\{PROJECT_NAME\}\}/g, config.projectName)
}

type StaticModuleEntry = {
  id: string
  from: string | null
}

const TRUTHY_ENV_VALUES = new Set(['1', 'true', 'yes', 'on'])

function isTruthyEnvFlag(value: string | undefined): boolean {
  return typeof value === 'string' && TRUTHY_ENV_VALUES.has(value.trim().toLowerCase())
}

export function isPrivateEnterprisePackage(packageName: string | null | undefined): boolean {
  if (typeof packageName !== 'string') return false
  return packageName === '@open-mercato/enterprise' || packageName.startsWith('@open-mercato/enterprise-')
}

function isPrivateEnterpriseSourcePath(sourcePath: unknown): boolean {
  return typeof sourcePath === 'string' && (
    sourcePath.startsWith('node_modules/@open-mercato/enterprise/')
    || sourcePath.startsWith('node_modules/@open-mercato/enterprise-')
  )
}

export function isPrivateEnterpriseModuleFact(fact: unknown): boolean {
  if (!fact || typeof fact !== 'object') return false
  const record = fact as { sourcePackage?: unknown; sourceRoot?: unknown }
  if (typeof record.sourcePackage === 'string' && isPrivateEnterprisePackage(record.sourcePackage)) {
    return true
  }
  return isPrivateEnterpriseSourcePath(record.sourceRoot)
}

// AST-parse the static `enabledModules` array literal in the scaffolded app's
// src/modules.ts and collect each entry's `id` and `from`. Only the static literal
// is read (conditional .push()/spread entries are intentionally not seen — see spec D6).
function tryReadEnabledModules(modulesPath: string): { parsed: boolean; entries: StaticModuleEntry[] } {
  if (!existsSync(modulesPath)) return { parsed: false, entries: [] }
  try {
    const project = new Project({ useInMemoryFileSystem: true })
    const sourceFile = project.createSourceFile('modules.ts', readFileSync(modulesPath, 'utf-8'))
    const declaration = sourceFile.getVariableDeclaration('enabledModules')
    const arrayLiteral = declaration?.getInitializerIfKind(SyntaxKind.ArrayLiteralExpression)
    if (!arrayLiteral) return { parsed: false, entries: [] }
    const entries: StaticModuleEntry[] = []
    for (const element of arrayLiteral.getElements()) {
      const objectLiteral = element.asKind(SyntaxKind.ObjectLiteralExpression)
      if (!objectLiteral) continue
      const idProperty = objectLiteral.getProperty('id')?.asKind(SyntaxKind.PropertyAssignment)
      const idValue = idProperty?.getInitializerIfKind(SyntaxKind.StringLiteral)?.getLiteralValue()
      if (!idValue) continue
      const fromProperty = objectLiteral.getProperty('from')?.asKind(SyntaxKind.PropertyAssignment)
      const fromValue = fromProperty?.getInitializerIfKind(SyntaxKind.StringLiteral)?.getLiteralValue() ?? null
      entries.push({ id: idValue, from: fromValue })
    }
    return { parsed: true, entries }
  } catch {
    return { parsed: false, entries: [] }
  }
}

export function readEnabledModuleIds(modulesPath: string): string[] {
  return tryReadEnabledModules(modulesPath).entries.map((entry) => entry.id)
}

export function isEnterpriseDistributionSelected(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return isTruthyEnvFlag(env.OM_ENABLE_ENTERPRISE_MODULES)
}

export function shouldIncludeEnterpriseModuleFacts(
  targetDir: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (isEnterpriseDistributionSelected(env)) return true
  const parsed = tryReadEnabledModules(join(targetDir, 'src', 'modules.ts'))
  return parsed.entries.some((entry) => isPrivateEnterprisePackage(entry.from))
}

export function collectPrivateEnterpriseModuleIds(guidesDir: string): Set<string> {
  const ids = new Set<string>()
  for (const fileName of ['module-facts.v2.json', 'module-facts.json']) {
    const factsPath = join(guidesDir, fileName)
    if (!existsSync(factsPath)) continue
    try {
      const parsed = JSON.parse(readFileSync(factsPath, 'utf-8')) as Record<string, unknown>
      for (const [moduleId, fact] of Object.entries(parsed)) {
        if (isPrivateEnterpriseModuleFact(fact)) ids.add(moduleId)
      }
      if (ids.size > 0) return ids
    } catch {
      // Ignore malformed sidecars and try the next candidate.
    }
  }
  return ids
}

export function filterModuleFactsForPublicScaffold(
  factsByModule: Record<string, unknown>,
  extraEnterpriseModuleIds?: ReadonlySet<string>,
): Record<string, unknown> {
  const enterpriseIds = new Set<string>(extraEnterpriseModuleIds ?? [])
  for (const [moduleId, fact] of Object.entries(factsByModule)) {
    if (isPrivateEnterpriseModuleFact(fact)) enterpriseIds.add(moduleId)
  }

  const filtered: Record<string, unknown> = {}
  for (const [moduleId, fact] of Object.entries(factsByModule)) {
    if (enterpriseIds.has(moduleId)) continue
    if (!fact || typeof fact !== 'object') {
      filtered[moduleId] = fact
      continue
    }
    const record = fact as Record<string, unknown>
    const extensionSurfaces = record.extensionSurfaces
    if (
      extensionSurfaces
      && typeof extensionSurfaces === 'object'
      && Array.isArray((extensionSurfaces as { incoming?: unknown }).incoming)
    ) {
      const surfacesRecord = extensionSurfaces as Record<string, unknown>
      const incoming = surfacesRecord.incoming as Array<Record<string, unknown>>
      const publicIncoming = incoming.filter((entry) => {
        const contributor = typeof entry?.contributorModuleId === 'string' ? entry.contributorModuleId : null
        const source = entry?.source && typeof entry.source === 'object'
          ? (entry.source as { sourcePath?: unknown; path?: unknown })
          : null
        if (contributor && enterpriseIds.has(contributor)) return false
        if (isPrivateEnterpriseSourcePath(source?.sourcePath) || isPrivateEnterpriseSourcePath(source?.path)) {
          return false
        }
        return true
      })
      if (publicIncoming.length !== incoming.length) {
        filtered[moduleId] = {
          ...record,
          extensionSurfaces: {
            ...surfacesRecord,
            incoming: publicIncoming,
          },
        }
        continue
      }
    }
    filtered[moduleId] = fact
  }
  return filtered
}

export function filterIncomingContributionsMarkdown(
  markdown: string,
  enterpriseModuleIds: ReadonlySet<string>,
): string | null {
  const lines = markdown.split('\n')
  const out: string[] = []
  let inTable = false
  let remainingRows = 0

  for (const line of lines) {
    if (line.startsWith('|---')) {
      inTable = true
      out.push(line)
      continue
    }
    if (inTable && line.startsWith('|')) {
      const cells = line.split('|').map((cell) => cell.trim())
      const contributor = cells[1] ?? ''
      const referencesEnterprise =
        enterpriseModuleIds.has(contributor)
        || line.includes('node_modules/@open-mercato/enterprise/')
        || line.includes('node_modules/@open-mercato/enterprise-')
      if (referencesEnterprise) continue
      remainingRows += 1
      out.push(line)
      continue
    }
    if (inTable && !line.startsWith('|')) {
      inTable = false
    }
    out.push(line)
  }

  if (remainingRows === 0) return null
  return out.join('\n')
}

export function removeSectionFromModuleIndexMarkdown(indexMarkdown: string, sectionFileName: string): string {
  const escaped = sectionFileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const bulletPattern = new RegExp(`^- \\[[^\\]]+\\]\\(${escaped}\\)[^\\n]*\\n?`, 'gm')
  if (!bulletPattern.test(indexMarkdown)) return indexMarkdown
  const withoutBullet = indexMarkdown.replace(bulletPattern, '')
  return withoutBullet.replace(
    /(<!-- end module facts: [^\s]+ — )(\d+)( section(s)? -->)/,
    (_, prefix: string, count: string, _suffix: string) => {
      const nextCount = Math.max(0, Number(count) - 1)
      return `${prefix}${nextCount} ${nextCount === 1 ? 'section' : 'sections'} -->`
    },
  )
}

// Resolve which per-module fact-sheets to ship: the intersection of the bundled
// fact-sheets (the D5 allowlist, materialized by build.mjs) with the app's enabled
// modules. Falls back to the full public bundled set when the enabled set cannot be
// read (R5 — degraded, never empty). Private Enterprise modules are excluded unless
// the target app enables Enterprise modules.
export function selectModuleFactSheets(
  targetDir: string,
  modulesSubdir: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const includeEnterprise = shouldIncludeEnterpriseModuleFacts(targetDir, env)
  const enterpriseModuleIds = includeEnterprise
    ? new Set<string>()
    : collectPrivateEnterpriseModuleIds(dirname(modulesSubdir))
  const available = existsSync(modulesSubdir)
    ? readdirSync(modulesSubdir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(join(modulesSubdir, entry.name, 'index.md')))
        .map((entry) => entry.name)
        .filter((moduleId) => !enterpriseModuleIds.has(moduleId))
    : []
  if (available.length === 0) return []
  const parsed = tryReadEnabledModules(join(targetDir, 'src', 'modules.ts'))
  if (!parsed.parsed) return available
  const enabled = new Set(parsed.entries.map((entry) => entry.id))
  const selected = available.filter((moduleId) => enabled.has(moduleId))
  return selected
}

const MODULE_GUIDES_START = '<!-- om:module-guides:start -->'
const MODULE_GUIDES_END = '<!-- om:module-guides:end -->'

// The generated standalone root must stay well under Codex's 32 KiB
// project_doc_max_bytes so a routed chain (root + guide + skill) still fits.
export const STANDALONE_ROOT_TARGET_BYTES = 12 * 1024

export type ModuleGuidesRenderOptions = {
  // Emit the O(1) pointer form instead of enumerating every id. The inline index
  // is the better prompt, so callers only ask for this when the enumerated one
  // would push the root past its byte target.
  compact?: boolean
}

export function renderModuleGuidesBlock(
  selected: string[],
  options: ModuleGuidesRenderOptions = {},
): string {
  if (selected.length === 0) return '_No module fact-sheets are bundled for this app._'
  const index = options.compact
    ? `Enabled module facts: ${selected.length} sheets bundled, too many to index inline — list the module facts directory to see which modules have one.`
    : `Enabled module facts: ${selected.map((moduleId) => `\`${moduleId}\``).join(',')}.`
  return [
    index,
    '',
    'Load `.ai/guides/modules/<id>/index.md` only for a targeted installed module/host; never preload all module facts.',
  ].join('\n')
}

// Regenerate the marker-delimited Module-Specific Guides block in the written
// AGENTS.md from the selected module set. Replaces strictly between the markers so
// surrounding prose is untouched and repeat runs are idempotent.
export function injectModuleGuides(
  agentsMdPath: string,
  selected: string[],
  options: ModuleGuidesRenderOptions = {},
): void {
  if (!existsSync(agentsMdPath)) return
  const content = readFileSync(agentsMdPath, 'utf-8')
  const startIndex = content.indexOf(MODULE_GUIDES_START)
  const endIndex = content.indexOf(MODULE_GUIDES_END)
  if (startIndex === -1 || endIndex === -1 || endIndex < startIndex) {
    console.warn(
      `[agentic] Module-Specific Guides markers (${MODULE_GUIDES_START} … ${MODULE_GUIDES_END}) not found in ${agentsMdPath}; the per-module guide list was not generated.`,
    )
    return
  }
  const before = content.slice(0, startIndex + MODULE_GUIDES_START.length)
  const after = content.slice(endIndex)
  const next = `${before}\n${renderModuleGuidesBlock(selected, options)}\n${after}`
  if (next !== content) writeFileSync(agentsMdPath, next)
}

// Last step of harness generation: every tool generator has finished patching
// AGENTS.md, so this is the only point where the final root size is known. The
// enumerated module index is the one block that grows with the app, so it is
// also the one that sheds bytes when the root would otherwise blow its target.
export function enforceRootInstructionBudget(
  agentsMdPath: string,
  selected: string[],
  maxBytes: number = STANDALONE_ROOT_TARGET_BYTES,
): boolean {
  if (!existsSync(agentsMdPath)) return false
  if (Buffer.byteLength(readFileSync(agentsMdPath)) <= maxBytes) return false
  injectModuleGuides(agentsMdPath, selected, { compact: true })
  return true
}

function ensureDir(filePath: string): void {
  const dir = dirname(filePath)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
}

function writeTemplate(srcRelative: string, destPath: string, config: AgenticConfig): void {
  const srcPath = join(AGENTIC_DIR, srcRelative)
  const content = readFileSync(srcPath, 'utf-8')
  ensureDir(destPath)
  writeFileSync(destPath, resolvePlaceholders(content, config))
}

const TEXT_EXTENSIONS = new Set(['.cjs', '.json', '.md', '.mdc', '.mjs', '.sh', '.ts', '.txt'])

function isTextAsset(path: string): boolean {
  const dot = path.lastIndexOf('.')
  return dot === -1 || TEXT_EXTENSIONS.has(path.slice(dot))
}

function listFiles(root: string): string[] {
  if (!existsSync(root)) return []
  const files: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const absolute = join(root, entry.name)
    if (entry.isDirectory()) {
      files.push(...listFiles(absolute))
    } else if (entry.isFile()) {
      files.push(absolute)
    }
  }
  return files
}

function copyTree(sourceRoot: string, destinationRoot: string, config: AgenticConfig): void {
  for (const sourcePath of listFiles(sourceRoot)) {
    const destinationPath = join(destinationRoot, relative(sourceRoot, sourcePath))
    ensureDir(destinationPath)
    if (isTextAsset(sourcePath)) {
      writeFileSync(destinationPath, resolvePlaceholders(readFileSync(sourcePath, 'utf8'), config))
    } else {
      copyFileSync(sourcePath, destinationPath)
    }
    if (process.platform !== 'win32') chmodSync(destinationPath, statSync(sourcePath).mode & 0o777)
  }
}

function targetPathsForTree(sourceRoot: string, destinationRoot: string): string[] {
  return listFiles(sourceRoot).map((sourcePath) => join(destinationRoot, relative(sourceRoot, sourcePath)))
}

function hashFile(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function harnessGeneratorId(): string {
  try {
    const upstream = JSON.parse(readFileSync(join(GUIDES_DIR, 'upstream', 'manifest.json'), 'utf8')) as {
      generator?: unknown
    }
    const generator = typeof upstream.generator === 'string' ? upstream.generator : ''
    const version = generator.slice(generator.lastIndexOf('@') + 1)
    if (version && version !== generator) return `open-mercato-agentic@${version}`
  } catch {
    // Source-mode tests may not have built upstream snapshots yet.
  }
  return 'open-mercato-agentic@unknown'
}

function externalSkillNames(targetDir: string): Set<string> {
  try {
    const tiers = JSON.parse(readFileSync(join(targetDir, '.ai', 'skills', 'tiers.json'), 'utf8')) as {
      external?: { skills?: unknown }
    }
    return new Set(Array.isArray(tiers.external?.skills) ? tiers.external.skills.filter((name): name is string => typeof name === 'string') : [])
  } catch {
    return new Set()
  }
}

/** Finalize ownership only after tool patching and agent-selection persistence. */
export function finalizeHarnessManifest(config: AgenticConfig, selectedTools: string[]): void {
  const { targetDir } = config
  const selectedModules = selectModuleFactSheets(targetDir, join(GUIDES_DIR, 'modules'))
  const paths = new Set<string>([
    join(targetDir, 'AGENTS.md'),
    ...targetPathsForTree(join(AGENTIC_DIR, 'ai'), join(targetDir, '.ai')),
    ...targetPathsForTree(join(AGENTIC_DIR, 'scripts'), join(targetDir, 'scripts')),
  ])

  for (const file of readdirSync(GUIDES_DIR)) {
    if (
      file.endsWith('.md')
      || file === 'module-facts.json'
      || file === 'module-facts.v2.json'
      || file === 'reference-module-facts.json'
    ) {
      paths.add(join(targetDir, '.ai', 'guides', file))
    }
  }
  for (const file of listFiles(join(GUIDES_DIR, 'upstream'))) {
    paths.add(join(targetDir, '.ai', 'guides', 'upstream', relative(join(GUIDES_DIR, 'upstream'), file)))
  }
  for (const file of listFiles(join(GUIDES_DIR, 'reference-modules'))) {
    paths.add(join(targetDir, '.ai', 'guides', 'reference-modules', relative(join(GUIDES_DIR, 'reference-modules'), file)))
  }
  for (const moduleId of selectedModules) {
    const sourceRoot = join(GUIDES_DIR, 'modules', moduleId)
    const destinationRoot = join(targetDir, '.ai', 'guides', 'modules', moduleId)
    for (const file of targetPathsForTree(sourceRoot, destinationRoot)) paths.add(file)
  }

  if (selectedTools.includes('claude-code')) {
    paths.add(join(targetDir, 'CLAUDE.md'))
    paths.add(join(targetDir, '.claude', 'settings.json'))
    paths.add(join(targetDir, '.claude', 'hooks', 'entity-migration-check.ts'))
    if (config.experimentalHooksValidator) {
      paths.add(join(targetDir, '.claude', 'hooks', 'gate-evidence.ts'))
    }
    paths.add(join(targetDir, '.mcp.json.example'))
  }
  if (selectedTools.includes('codex')) {
    paths.add(join(targetDir, '.codex', 'mcp.json.example'))
    if (config.experimentalHooksValidator) {
      paths.add(join(targetDir, '.codex', 'hooks.json'))
      paths.add(join(targetDir, '.codex', 'hooks', 'gate-evidence.mjs'))
    }
  }
  if (selectedTools.includes('cursor')) {
    paths.add(join(targetDir, '.cursor', 'hooks.json'))
    paths.add(join(targetDir, '.cursor', 'hooks', 'entity-migration-check.mjs'))
    paths.add(join(targetDir, '.cursor', 'mcp.json.example'))
    paths.add(join(targetDir, '.cursor', 'rules', 'open-mercato.mdc'))
    paths.add(join(targetDir, '.cursor', 'rules', 'entity-guard.mdc'))
    paths.add(join(targetDir, '.cursor', 'rules', 'generated-guard.mdc'))
    if (config.experimentalHooksValidator) {
      paths.add(join(targetDir, '.cursor', 'hooks', 'gate-evidence.mjs'))
    }
  }
  if (selectedTools.includes('github-copilot')) {
    paths.add(join(targetDir, '.github', 'copilot-instructions.md'))
    paths.add(join(targetDir, '.github', 'instructions', 'entity-guard.instructions.md'))
    paths.add(join(targetDir, '.github', 'instructions', 'generated-guard.instructions.md'))
    paths.add(join(targetDir, '.vscode', 'mcp.json.example'))
  }

  const manifestPath = join(targetDir, '.ai', 'harness', 'manifest.json')
  const externalSkills = externalSkillNames(targetDir)
  paths.delete(manifestPath)
  const files = [...paths]
    .filter((path) => existsSync(path))
    .sort((left, right) => left.localeCompare(right))
    .map((path) => {
      const relativePath = relative(targetDir, path).replace(/\\/g, '/')
      const skillName = relativePath.match(/^\.ai\/skills\/([^/]+)\//)?.[1]
      return {
        path: relativePath,
        sha256: hashFile(path),
        source: skillName ? (externalSkills.has(skillName) ? 'external-override' : 'local-skill') : 'generated',
        userEditable:
          relativePath === 'AGENTS.md'
          || relativePath === '.ai/agentic.config.json'
          || relativePath === '.ai/lessons.md'
          || relativePath.startsWith('.ai/lessons/'),
      }
    })
  ensureDir(manifestPath)
  const temporaryManifestPath = `${manifestPath}.tmp-${process.pid}-${Date.now()}`
  try {
    writeFileSync(temporaryManifestPath, `${JSON.stringify({ version: 1, generator: harnessGeneratorId(), files }, null, 2)}\n`)
    renameSync(temporaryManifestPath, manifestPath)
  } finally {
    rmSync(temporaryManifestPath, { force: true })
  }
}

export function generateShared(config: AgenticConfig): void {
  const { targetDir } = config

  // Resolve which per-module fact-sheets this app gets (enabled ∩ bundled allowlist).
  const selectedModules = selectModuleFactSheets(targetDir, join(GUIDES_DIR, 'modules'))

  // One recursive mapping owns all shared harness assets. This intentionally
  // replaces the former per-skill copy list so new references/evals/scripts are
  // emitted automatically by both create-app and the CLI mirror.
  writeTemplate('AGENTS.md.template', join(targetDir, 'AGENTS.md'), config)
  copyTree(join(AGENTIC_DIR, 'ai'), join(targetDir, '.ai'), config)
  copyTree(join(AGENTIC_DIR, 'scripts'), join(targetDir, 'scripts'), config)

  // Package & conceptual guides are copied wholesale (framework-wide). Per-module
  // fact-sheets (.ai/guides/modules/<module>/) are filtered to the app's enabled
  // module set. Public scaffolds strip private @open-mercato/enterprise* facts from
  // v1/v2 sidecars and incoming-contribution tables while preserving both JSON
  // versions and Enterprise scaffold behavior when Enterprise is enabled.
  if (existsSync(GUIDES_DIR)) {
    const includeEnterprise = shouldIncludeEnterpriseModuleFacts(targetDir)
    const enterpriseModuleIds = includeEnterprise
      ? new Set<string>()
      : collectPrivateEnterpriseModuleIds(GUIDES_DIR)
    const guidesDestDir = join(targetDir, '.ai', 'guides')
    for (const file of readdirSync(GUIDES_DIR)) {
      if (file.endsWith('.md')) {
        const destPath = join(guidesDestDir, file)
        ensureDir(destPath)
        copyFileSync(join(GUIDES_DIR, file), destPath)
      }
    }

    for (const factsFile of ['module-facts.json', 'module-facts.v2.json'] as const) {
      const sourcePath = join(GUIDES_DIR, factsFile)
      if (!existsSync(sourcePath)) continue
      const destPath = join(guidesDestDir, factsFile)
      ensureDir(destPath)
      if (includeEnterprise) {
        copyFileSync(sourcePath, destPath)
      } else {
        const parsed = JSON.parse(readFileSync(sourcePath, 'utf-8')) as Record<string, unknown>
        const filtered = filterModuleFactsForPublicScaffold(parsed, enterpriseModuleIds)
        writeFileSync(destPath, `${JSON.stringify(filtered, null, 2)}\n`)
      }
    }

    const referenceFactsPath = join(GUIDES_DIR, 'reference-module-facts.json')
    if (existsSync(referenceFactsPath)) {
      const destPath = join(guidesDestDir, 'reference-module-facts.json')
      ensureDir(destPath)
      copyFileSync(referenceFactsPath, destPath)
    }

    copyTree(join(GUIDES_DIR, 'upstream'), join(guidesDestDir, 'upstream'), config)
    copyTree(join(GUIDES_DIR, 'reference-modules'), join(guidesDestDir, 'reference-modules'), config)

    const modulesSubdir = join(GUIDES_DIR, 'modules')
    for (const moduleId of selectedModules) {
      const destModuleDir = join(guidesDestDir, 'modules', moduleId)
      copyTree(join(modulesSubdir, moduleId), destModuleDir, config)
      if (!includeEnterprise && enterpriseModuleIds.size > 0) {
        const incomingFile = 'incoming-installed-contributions.md'
        const incomingPath = join(destModuleDir, incomingFile)
        if (existsSync(incomingPath)) {
          const original = readFileSync(incomingPath, 'utf-8')
          const filtered = filterIncomingContributionsMarkdown(original, enterpriseModuleIds)
          if (filtered === null) {
            rmSync(incomingPath, { force: true })
            const indexPath = join(destModuleDir, 'index.md')
            if (existsSync(indexPath)) {
              const updatedIndex = removeSectionFromModuleIndexMarkdown(
                readFileSync(indexPath, 'utf-8'),
                incomingFile,
              )
              writeFileSync(indexPath, updatedIndex)
            }
          } else if (filtered !== original) {
            writeFileSync(incomingPath, filtered)
          }
        }
      }
    }
  }

  injectModuleGuides(join(targetDir, 'AGENTS.md'), selectedModules)
}

/** Run after every tool generator has patched AGENTS.md, before the manifest is hashed. */
export function enforceGeneratedRootBudget(
  config: AgenticConfig,
  maxBytes: number = STANDALONE_ROOT_TARGET_BYTES,
): boolean {
  const { targetDir } = config
  const selectedModules = selectModuleFactSheets(targetDir, join(GUIDES_DIR, 'modules'))
  return enforceRootInstructionBudget(join(targetDir, 'AGENTS.md'), selectedModules, maxBytes)
}

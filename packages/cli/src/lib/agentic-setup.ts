/**
 * Agentic setup for the CLI `agentic:init` command.
 *
 * Source files live in packages/create-app/agentic/ and are copied
 * to packages/cli/dist/agentic/ during build (see build.mjs).
 * This module reads those files at runtime — no embedded string constants.
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, dirname, basename, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Project, SyntaxKind } from 'ts-morph'

const moduleDir = dirname(fileURLToPath(import.meta.url))
// In the built output (dist/lib/agentic-setup.js), moduleDir is dist/lib/.
// agentic/ is copied to dist/agentic/ by build.mjs.
const bundledAgenticDir = join(moduleDir, '..', 'agentic')
const AGENTIC_DIR = existsSync(bundledAgenticDir)
  ? bundledAgenticDir
  : join(moduleDir, '..', '..', '..', 'create-app', 'agentic')
const GUIDES_DIR = join(AGENTIC_DIR, 'guides')

type AskFn = (question: string) => Promise<string>

interface AgenticSetupOptions {
  tool?: string
  force?: boolean
  updateHarness?: boolean
  experimentalHooksValidator?: boolean
}

interface AgenticConfig {
  projectName: string
  targetDir: string
  experimentalHooksValidator: boolean
}

interface HarnessManifestFile {
  path: string
  sha256: string
  source: string
  userEditable: boolean
}

interface HarnessManifest {
  version: number
  generator: string
  /** Tools switched off while their marker file stayed in the app; see `applyHarnessUpdate`. */
  deselectedTools?: string[]
  files: HarnessManifestFile[]
}

// ─── Helpers ─────────────────────────────────────────────────────────────

function resolvePlaceholders(content: string, config: AgenticConfig): string {
  return content.replace(/\{\{PROJECT_NAME\}\}/g, config.projectName)
}

function ensureDir(filePath: string): void {
  const dir = dirname(filePath)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
}

function writeTemplate(srcDir: string, srcRelative: string, destPath: string, config: AgenticConfig): void {
  const srcPath = join(srcDir, srcRelative)
  const content = readFileSync(srcPath, 'utf-8')
  ensureDir(destPath)
  writeFileSync(destPath, resolvePlaceholders(content, config))
}

function copyFile(srcDir: string, srcRelative: string, destPath: string): void {
  const srcPath = join(srcDir, srcRelative)
  ensureDir(destPath)
  copyFileSync(srcPath, destPath)
}

// ─── Module fact-sheet selection (mirrors packages/create-app/src/setup/tools/shared.ts) ──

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

// AST-parse the static `enabledModules` array literal in the app's src/modules.ts
// and collect each entry's `id` and `from`. Only the static literal is read
// (conditional .push()/spread entries are intentionally not seen — see spec D6).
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

export function shouldIncludeEnterpriseModuleFacts(
  targetDir: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (isTruthyEnvFlag(env.OM_ENABLE_ENTERPRISE_MODULES)) return true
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
function injectModuleGuides(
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
    if (entry.isDirectory()) files.push(...listFiles(absolute))
    else if (entry.isFile()) files.push(absolute)
  }
  return files
}

/**
 * The Claude Code hook files a scaffold installs, read from the agentic source tree.
 *
 * Enumerating them by hand let `settings.json` register `gate-evidence.ts` while this
 * generator kept copying only `entity-migration-check.ts`, so `mercato agentic:init` wrote a
 * hook registration pointing at a file that was never created. Deriving the list from disk
 * keeps this path and the create-app wizard in step whenever a hook is added.
 */
function claudeHookFiles(experimentalHooksValidator: boolean): string[] {
  const hooksDir = join(AGENTIC_DIR, 'claude-code', 'hooks')
  return listFiles(hooksDir)
    .map((file) => relative(hooksDir, file).replaceAll('\\', '/'))
    .filter((file) => experimentalHooksValidator || file !== 'gate-evidence.ts')
}

function resolveExperimentalHooksValidator(
  explicitValue?: boolean,
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  if (explicitValue !== undefined) return explicitValue

  const token = environment.OM_HARNESS_EXPERIMENTAL_HOOKS_VALIDATOR?.trim().toLowerCase()
  if (!token) return false
  if (['1', 'true', 'yes', 'on'].includes(token)) return true
  if (['0', 'false', 'no', 'off'].includes(token)) return false

  throw new Error(
    'OM_HARNESS_EXPERIMENTAL_HOOKS_VALIDATOR must be one of: 1, true, yes, on, 0, false, no, off',
  )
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

function hashFile(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function canonicalHarnessRoot(root: string): string {
  const resolved = resolve(root)
  if (!existsSync(resolved)) {
    throw new Error(`Harness root must be an existing directory: ${resolved}`)
  }
  const canonical = realpathSync(resolved)
  const entry = lstatSync(canonical, { throwIfNoEntry: false })
  if (!entry || !entry.isDirectory()) {
    throw new Error(`Harness root must be an existing directory: ${resolved}`)
  }
  return canonical
}

/**
 * Validate a managed path without following any link below the canonical app
 * root. A lexical containment check alone is insufficient: `app/.ai -> /tmp`
 * would otherwise make an apparently safe update write outside the app.
 */
function assertManagedPath(root: string, path: string, options: { leaf?: 'file' | 'any' } = {}): void {
  const absolutePath = resolve(path)
  const normalizedRelative = relative(root, absolutePath)
  if (
    normalizedRelative === '..' ||
    normalizedRelative.startsWith(`..${sep}`)
  ) {
    throw new Error(`Harness-managed path escapes its root: ${absolutePath}`)
  }
  if (normalizedRelative === '') return

  const components = normalizedRelative.split(sep).filter(Boolean)
  let current = root
  for (let index = 0; index < components.length; index += 1) {
    current = join(current, components[index])
    const entry = lstatSync(current, { throwIfNoEntry: false })
    if (!entry) return
    if (entry.isSymbolicLink()) {
      throw new Error(`Harness-managed path contains a symbolic-link component: ${current}`)
    }
    const isLeaf = index === components.length - 1
    if (!isLeaf && !entry.isDirectory()) {
      throw new Error(`Harness-managed path component is not a directory: ${current}`)
    }
    if (isLeaf && options.leaf === 'file' && !entry.isFile()) {
      throw new Error(`Harness-managed file is not a regular file: ${current}`)
    }
  }
}

function ensureManagedParent(root: string, filePath: string): void {
  const parent = dirname(filePath)
  const normalizedRelative = relative(root, parent)
  if (normalizedRelative === '..' || normalizedRelative.startsWith(`..${sep}`)) {
    throw new Error(`Harness-managed path escapes its root: ${filePath}`)
  }
  let current = root
  for (const component of normalizedRelative.split(sep).filter(Boolean)) {
    assertManagedPath(root, current)
    current = join(current, component)
    const entry = lstatSync(current, { throwIfNoEntry: false })
    if (!entry) mkdirSync(current)
    const created = lstatSync(current, { throwIfNoEntry: false })
    if (!created || created.isSymbolicLink() || !created.isDirectory()) {
      throw new Error(`Harness-managed path component is not a real directory: ${current}`)
    }
  }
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

function atomicCopyFile(sourcePath: string, destinationPath: string, managedRoot?: string): void {
  if (managedRoot) {
    assertManagedPath(managedRoot, destinationPath, { leaf: 'file' })
    ensureManagedParent(managedRoot, destinationPath)
  } else {
    ensureDir(destinationPath)
  }
  const temporaryPath = `${destinationPath}.tmp-${process.pid}-${Date.now()}`
  try {
    if (managedRoot) assertManagedPath(managedRoot, temporaryPath, { leaf: 'file' })
    copyFileSync(sourcePath, temporaryPath)
    if (process.platform !== 'win32') chmodSync(temporaryPath, statSync(sourcePath).mode & 0o777)
    if (managedRoot) {
      assertManagedPath(managedRoot, dirname(destinationPath))
      assertManagedPath(managedRoot, destinationPath, { leaf: 'file' })
      assertManagedPath(managedRoot, temporaryPath, { leaf: 'file' })
    }
    renameSync(temporaryPath, destinationPath)
  } finally {
    if (!managedRoot || !lstatSync(temporaryPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
      rmSync(temporaryPath, { force: true })
    }
  }
}

function atomicWriteFile(destinationPath: string, content: string, managedRoot?: string): void {
  if (managedRoot) {
    assertManagedPath(managedRoot, destinationPath, { leaf: 'file' })
    ensureManagedParent(managedRoot, destinationPath)
  } else {
    ensureDir(destinationPath)
  }
  const temporaryPath = `${destinationPath}.tmp-${process.pid}-${Date.now()}`
  try {
    if (managedRoot) assertManagedPath(managedRoot, temporaryPath, { leaf: 'file' })
    writeFileSync(temporaryPath, content)
    if (managedRoot) {
      assertManagedPath(managedRoot, dirname(destinationPath))
      assertManagedPath(managedRoot, destinationPath, { leaf: 'file' })
      assertManagedPath(managedRoot, temporaryPath, { leaf: 'file' })
    }
    renameSync(temporaryPath, destinationPath)
  } finally {
    if (!managedRoot || !lstatSync(temporaryPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
      rmSync(temporaryPath, { force: true })
    }
  }
}

function resolveManifestPath(root: string, relativePath: string): string | null {
  if (!relativePath || relativePath.includes('\0')) return null
  const absolutePath = resolve(root, relativePath)
  const normalizedRelative = relative(root, absolutePath)
  if (
    normalizedRelative === '' ||
    normalizedRelative === '..' ||
    normalizedRelative.startsWith(`..${sep}`)
  ) {
    return null
  }
  return absolutePath
}

function normalizeManifestRelativePath(path: string): string {
  return path.replace(/\\/g, '/')
}

function readHarnessManifest(manifestPath: string): HarnessManifest | null {
  if (!existsSync(manifestPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<HarnessManifest>
    if (
      typeof parsed.version !== 'number' ||
      typeof parsed.generator !== 'string' ||
      !Array.isArray(parsed.files)
    ) {
      return null
    }
    const files: HarnessManifestFile[] = []
    for (const entry of parsed.files) {
      if (
        !entry ||
        typeof entry.path !== 'string' ||
        typeof entry.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(entry.sha256) ||
        typeof entry.source !== 'string' ||
        typeof entry.userEditable !== 'boolean'
      ) {
        return null
      }
      files.push({ ...entry, path: normalizeManifestRelativePath(entry.path) })
    }
    const deselectedTools = Array.isArray(parsed.deselectedTools)
      ? parsed.deselectedTools.filter((id): id is string => typeof id === 'string')
      : []
    return {
      version: parsed.version,
      generator: parsed.generator,
      ...(deselectedTools.length > 0 ? { deselectedTools } : {}),
      files,
    }
  } catch {
    return null
  }
}

function targetPathsForTree(sourceRoot: string, destinationRoot: string): string[] {
  return listFiles(sourceRoot).map((sourcePath) => join(destinationRoot, relative(sourceRoot, sourcePath)))
}

function finalizeHarnessManifest(config: AgenticConfig, selectedTools: string[]): void {
  const { targetDir } = config
  const srcDir = join(AGENTIC_DIR, 'shared')
  const selectedModules = selectModuleFactSheets(targetDir, join(GUIDES_DIR, 'modules'))
  const paths = new Set<string>([
    join(targetDir, 'AGENTS.md'),
    ...targetPathsForTree(join(srcDir, 'ai'), join(targetDir, '.ai')),
    ...targetPathsForTree(join(srcDir, 'scripts'), join(targetDir, 'scripts')),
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
  for (const moduleId of selectedModules) {
    const sourceRoot = join(GUIDES_DIR, 'modules', moduleId)
    const destinationRoot = join(targetDir, '.ai', 'guides', 'modules', moduleId)
    for (const file of targetPathsForTree(sourceRoot, destinationRoot)) paths.add(file)
  }
  for (const file of listFiles(join(GUIDES_DIR, 'reference-modules'))) {
    paths.add(join(targetDir, '.ai', 'guides', 'reference-modules', relative(join(GUIDES_DIR, 'reference-modules'), file)))
  }
  if (selectedTools.includes('claude-code')) {
    paths.add(join(targetDir, 'CLAUDE.md'))
    paths.add(join(targetDir, '.claude', 'settings.json'))
    for (const hook of claudeHookFiles(config.experimentalHooksValidator)) {
      paths.add(join(targetDir, '.claude', 'hooks', hook))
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
    for (const relativePath of [
      'hooks.json',
      'hooks/entity-migration-check.mjs',
      'mcp.json.example',
      'rules/open-mercato.mdc',
      'rules/entity-guard.mdc',
      'rules/generated-guard.mdc',
    ]) {
      paths.add(join(targetDir, '.cursor', relativePath))
    }
    if (config.experimentalHooksValidator) {
      paths.add(join(targetDir, '.cursor', 'hooks', 'gate-evidence.mjs'))
    }
  }
  if (selectedTools.includes('github-copilot')) {
    for (const relativePath of GITHUB_COPILOT_HARNESS_FILES) {
      paths.add(join(targetDir, relativePath))
    }
  }
  const manifestPath = join(targetDir, '.ai', 'harness', 'manifest.json')
  const externalSkills = externalSkillNames(targetDir)
  paths.delete(manifestPath)
  const files = [...paths]
    .filter((path) => existsSync(path))
    .sort((left, right) => left.localeCompare(right))
    .map((path) => {
      const relativePath = normalizeManifestRelativePath(relative(targetDir, path))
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
  atomicWriteFile(
    manifestPath,
    `${JSON.stringify({ version: 1, generator: harnessGeneratorId(), files }, null, 2)}\n`,
  )
}

/**
 * Publish a fully generated harness candidate using the previous ownership
 * manifest as the only source of ownership. Modified owned files and exact-path
 * collisions with unknown files stay untouched; their candidate is written next
 * to them as `<path>.incoming` for explicit review.
 */
export type HarnessUpdateConflict = { path: string; candidate: string | null }

function preserveIncomingCandidate(
  targetRoot: string,
  destinationPath: string,
  sourcePath: string,
  relativePath: string,
): string {
  for (let suffix = 1; ; suffix += 1) {
    const label = suffix === 1 ? '.incoming' : `.incoming.${suffix}`
    const candidatePath = `${destinationPath}${label}`
    assertManagedPath(targetRoot, candidatePath, { leaf: 'file' })
    if (!existsSync(candidatePath)) {
      atomicCopyFile(sourcePath, candidatePath, targetRoot)
      return `${relativePath}${label}`
    }
    if (hashFile(candidatePath) === hashFile(sourcePath)) return `${relativePath}${label}`
  }
}

export function applyHarnessUpdate(
  targetDir: string,
  stagingDir: string,
  options: { force?: boolean } = {},
): HarnessUpdateConflict[] {
  const targetRoot = canonicalHarnessRoot(targetDir)
  const stagingRoot = canonicalHarnessRoot(stagingDir)
  const targetManifestPath = join(targetRoot, '.ai', 'harness', 'manifest.json')
  const stagingManifestPath = join(stagingRoot, '.ai', 'harness', 'manifest.json')
  assertManagedPath(targetRoot, targetManifestPath, { leaf: 'file' })
  assertManagedPath(stagingRoot, stagingManifestPath, { leaf: 'file' })
  const candidateManifest = readHarnessManifest(stagingManifestPath)
  if (!candidateManifest) {
    throw new Error('Generated harness candidate has a missing or invalid ownership manifest.')
  }

  const previousManifest = readHarnessManifest(targetManifestPath)
  const previousFiles = new Map(previousManifest?.files.map((entry) => [entry.path, entry]) ?? [])
  const candidatePaths = new Set(candidateManifest.files.map((entry) => entry.path))
  const candidates: Array<{
    entry: HarnessManifestFile
    sourcePath: string
    destinationPath: string
  }> = []

  // Validate the complete candidate before writing anything into the app.
  for (const entry of candidateManifest.files) {
    const sourcePath = resolveManifestPath(stagingRoot, entry.path)
    const destinationPath = resolveManifestPath(targetRoot, entry.path)
    if (sourcePath) assertManagedPath(stagingRoot, sourcePath, { leaf: 'file' })
    if (destinationPath) assertManagedPath(targetRoot, destinationPath, { leaf: 'file' })
    if (!sourcePath || !destinationPath || !existsSync(sourcePath) || hashFile(sourcePath) !== entry.sha256) {
      throw new Error(`Generated harness candidate is invalid for ${JSON.stringify(entry.path)}.`)
    }
    candidates.push({ entry, sourcePath, destinationPath })
  }

  const conflicts: HarnessUpdateConflict[] = []
  for (const { entry, sourcePath, destinationPath } of candidates) {
    if (options.force) {
      atomicCopyFile(sourcePath, destinationPath, targetRoot)
      continue
    }
    if (!existsSync(destinationPath)) {
      atomicCopyFile(sourcePath, destinationPath, targetRoot)
      continue
    }

    const currentHash = hashFile(destinationPath)
    const previousEntry = previousFiles.get(entry.path)
    if (currentHash === entry.sha256 || (previousEntry && currentHash === previousEntry.sha256)) {
      atomicCopyFile(sourcePath, destinationPath, targetRoot)
      continue
    }

    const candidate = preserveIncomingCandidate(targetRoot, destinationPath, sourcePath, entry.path)
    conflicts.push({ path: entry.path, candidate })
  }

  const retainedRetiredEntries: HarnessManifestFile[] = []
  for (const previousEntry of previousManifest?.files ?? []) {
    if (candidatePaths.has(previousEntry.path)) continue
    const destinationPath = resolveManifestPath(targetRoot, previousEntry.path)
    if (!destinationPath || !existsSync(destinationPath)) continue
    assertManagedPath(targetRoot, destinationPath, { leaf: 'file' })
    const isRetiredFlatModuleFact = !previousEntry.userEditable
      && /^\.ai\/guides\/(?:modules|reference-modules)\/[^/]+\.md$/.test(previousEntry.path)
    if (isRetiredFlatModuleFact) {
      rmSync(destinationPath, { force: true })
      continue
    }
    let unchanged = false
    try {
      unchanged = hashFile(destinationPath) === previousEntry.sha256
    } catch {
      // A user may replace a generated file with another filesystem object.
      // Preserve it and retain the ownership tombstone for a later review.
    }
    if (unchanged) {
      assertManagedPath(targetRoot, dirname(destinationPath))
      assertManagedPath(targetRoot, destinationPath, { leaf: 'file' })
      rmSync(destinationPath, { force: true })
    } else {
      retainedRetiredEntries.push(previousEntry)
      conflicts.push({ path: previousEntry.path, candidate: null })
    }
  }

  // The candidate hashes deliberately remain in the manifest for conflicts. If
  // the user accepts an .incoming file, a later update can recognize it as an
  // unmodified owned file. Until then the hash mismatch keeps preserving it.
  //
  // A Copilot guard file that outlives a run without Copilot (edited, or never
  // owned) would read as a Copilot selection on the next bare update, so the
  // manifest records that Copilot was switched off.
  const copilotSwitchedOff = !candidatePaths.has(GITHUB_COPILOT_MARKER_FILE)
    && existsSync(join(targetRoot, GITHUB_COPILOT_MARKER_FILE))
  const finalManifest: HarnessManifest = {
    ...candidateManifest,
    ...(copilotSwitchedOff ? { deselectedTools: ['github-copilot'] } : {}),
    files: [...candidateManifest.files, ...retainedRetiredEntries],
  }
  atomicWriteFile(targetManifestPath, `${JSON.stringify(finalManifest, null, 2)}\n`, targetRoot)
  return conflicts
}

// ─── Generators ──────────────────────────────────────────────────────────

function generateShared(config: AgenticConfig): void {
  const { targetDir } = config
  const srcDir = join(AGENTIC_DIR, 'shared')

  // Resolve which per-module fact-sheets this app gets (enabled ∩ bundled allowlist).
  const selectedModules = selectModuleFactSheets(targetDir, join(GUIDES_DIR, 'modules'))

  // One recursive mapping mirrors create-app's shared emitter.
  writeTemplate(srcDir, 'AGENTS.md.template', join(targetDir, 'AGENTS.md'), config)
  copyTree(join(srcDir, 'ai'), join(targetDir, '.ai'), config)
  copyTree(join(srcDir, 'scripts'), join(targetDir, 'scripts'), config)

  // Routed conceptual guides are copied wholesale (framework-wide). Per-module
  // fact-sheets (.ai/guides/modules/<module>/) are filtered to the app's enabled
  // module set. Public installations strip private @open-mercato/enterprise* facts
  // from v1/v2 sidecars and incoming-contribution tables while preserving both JSON
  // versions and Enterprise behavior when Enterprise is enabled.
  if (existsSync(GUIDES_DIR)) {
    const includeEnterprise = shouldIncludeEnterpriseModuleFacts(targetDir)
    const enterpriseModuleIds = includeEnterprise
      ? new Set<string>()
      : collectPrivateEnterpriseModuleIds(GUIDES_DIR)
    const guidesDestDir = join(targetDir, '.ai', 'guides')
    for (const file of readdirSync(GUIDES_DIR)) {
      if (!file.endsWith('.md')) continue
      const srcPath = join(GUIDES_DIR, file)
      const destPath = join(guidesDestDir, file)
      ensureDir(destPath)
      copyFileSync(srcPath, destPath)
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

function generateClaudeCode(config: AgenticConfig): void {
  const { targetDir } = config
  const srcDir = join(AGENTIC_DIR, 'claude-code')

  writeTemplate(srcDir, 'CLAUDE.md.template', join(targetDir, 'CLAUDE.md'), config)
  copyFile(
    srcDir,
    config.experimentalHooksValidator ? 'settings.experimental-hooks-validator.json' : 'settings.json',
    join(targetDir, '.claude', 'settings.json'),
  )
  for (const hook of claudeHookFiles(config.experimentalHooksValidator)) {
    copyFile(srcDir, `hooks/${hook}`, join(targetDir, '.claude', 'hooks', hook))
  }
  copyFile(srcDir, 'mcp.json.example', join(targetDir, '.mcp.json.example'))

  // The installer exclusively owns Claude's per-skill compatibility links.
}

function generateCodex(config: AgenticConfig): void {
  const { targetDir } = config
  const srcDir = join(AGENTIC_DIR, 'codex')

  const agentsPath = join(targetDir, 'AGENTS.md')
  if (existsSync(agentsPath)) {
    const enforcement = readFileSync(join(srcDir, 'enforcement-rules.md'), 'utf-8')
    let agents = readFileSync(agentsPath, 'utf-8')
    const MARKER_START = '<!-- CODEX_ENFORCEMENT_RULES_START -->'
    const MARKER_END = '<!-- CODEX_ENFORCEMENT_RULES_END -->'

    if (agents.includes(MARKER_START)) {
      const startIdx = agents.indexOf(MARKER_START)
      const endIdx = agents.indexOf(MARKER_END)
      if (endIdx !== -1) {
        agents = agents.slice(0, startIdx) + enforcement + agents.slice(endIdx + MARKER_END.length)
      }
    } else {
      const firstNewline = agents.indexOf('\n')
      if (firstNewline !== -1) {
        agents = agents.slice(0, firstNewline + 1) + '\n' + enforcement + '\n' + agents.slice(firstNewline + 1)
      } else {
        agents = agents + '\n\n' + enforcement
      }
    }
    writeFileSync(agentsPath, agents)
  }

  if (config.experimentalHooksValidator) {
    copyFile(srcDir, 'hooks.json', join(targetDir, '.codex', 'hooks.json'))
    copyFile(srcDir, 'hooks/gate-evidence.mjs', join(targetDir, '.codex', 'hooks', 'gate-evidence.mjs'))
  }
  copyFile(srcDir, 'mcp.json.example', join(targetDir, '.codex', 'mcp.json.example'))

  // No .codex/skills directory: Codex reads the canonical .agents/skills/,
  // which scripts/install-skills.sh populates.
}

function generateCursor(config: AgenticConfig): void {
  const { targetDir } = config
  const srcDir = join(AGENTIC_DIR, 'cursor')

  writeTemplate(srcDir, 'rules/open-mercato.mdc', join(targetDir, '.cursor', 'rules', 'open-mercato.mdc'), config)
  copyFile(srcDir, 'rules/entity-guard.mdc', join(targetDir, '.cursor', 'rules', 'entity-guard.mdc'))
  copyFile(srcDir, 'rules/generated-guard.mdc', join(targetDir, '.cursor', 'rules', 'generated-guard.mdc'))
  copyFile(
    srcDir,
    config.experimentalHooksValidator ? 'hooks.experimental-hooks-validator.json' : 'hooks.json',
    join(targetDir, '.cursor', 'hooks.json'),
  )
  copyFile(srcDir, 'hooks/entity-migration-check.mjs', join(targetDir, '.cursor', 'hooks', 'entity-migration-check.mjs'))
  if (config.experimentalHooksValidator) {
    copyFile(srcDir, 'hooks/gate-evidence.mjs', join(targetDir, '.cursor', 'hooks', 'gate-evidence.mjs'))
  }
  copyFile(srcDir, 'mcp.json.example', join(targetDir, '.cursor', 'mcp.json.example'))

  // No .cursor/skills directory: Cursor reads the canonical .agents/skills/,
  // which scripts/install-skills.sh populates.
}

function generateGithubCopilot(config: AgenticConfig): void {
  const { targetDir } = config
  const srcDir = join(AGENTIC_DIR, 'github-copilot')

  writeTemplate(srcDir, 'copilot-instructions.md.template', join(targetDir, '.github', 'copilot-instructions.md'), config)
  copyFile(srcDir, 'instructions/entity-guard.instructions.md', join(targetDir, '.github', 'instructions', 'entity-guard.instructions.md'))
  copyFile(srcDir, 'instructions/generated-guard.instructions.md', join(targetDir, '.github', 'instructions', 'generated-guard.instructions.md'))
  copyFile(srcDir, 'mcp.json.example', join(targetDir, '.vscode', 'mcp.json.example'))

  // No .github/skills directory: Copilot reads the canonical .agents/skills/,
  // which scripts/install-skills.sh populates.
}
// ─── Wizard ──────────────────────────────────────────────────────────────

const TOOLS = [
  { key: '1', label: 'Claude Code     (Anthropic)', id: 'claude-code' },
  { key: '2', label: 'Codex           (OpenAI)', id: 'codex' },
  { key: '3', label: 'Cursor          (Anysphere)', id: 'cursor' },
  { key: '4', label: 'GitHub Copilot  (GitHub)', id: 'github-copilot' },
  { key: '5', label: 'Multiple tools  (select individually)', id: 'multiple' },
  { key: '6', label: 'Skip — set up manually later', id: 'skip' },
] as const

const SELECTABLE = TOOLS.filter((t) => t.id !== 'multiple' && t.id !== 'skip')

/**
 * The agents whose SKILL directories `scripts/install-skills.mjs` manages.
 * GitHub Copilot is selectable here but reads instruction files under
 * `.github/`, not a skills directory, so the installer does not know that id —
 * naming it in `agents.ignore` aborts the install with "unknown agent".
 */
const SKILL_MANAGED_AGENT_IDS = ['claude-code', 'codex', 'cursor']

/** Files `generateGithubCopilot` writes, relative to the app root. */
const GITHUB_COPILOT_HARNESS_FILES = [
  '.github/copilot-instructions.md',
  '.github/instructions/entity-guard.instructions.md',
  '.github/instructions/generated-guard.instructions.md',
  '.vscode/mcp.json.example',
]
const GITHUB_COPILOT_MARKER_FILE = '.github/instructions/entity-guard.instructions.md'

function persistedAgentSelection(targetDir: string): string[] | null {
  const selectableIds = SELECTABLE.map((tool) => tool.id)
  const manifest = readHarnessManifest(join(targetDir, '.ai', 'harness', 'manifest.json'))
  const owned = new Set(manifest?.files.map((entry) => entry.path) ?? [])
  // Copilot is never listed in `agents.ignore` (it is not skill-managed), so
  // tiers.json cannot say whether the app selected it. Its harness-specific
  // guard file can, unless the manifest records that Copilot was switched off;
  // a plain `.github/copilot-instructions.md` may be the user's own.
  const hasGithubCopilotHarness = !manifest?.deselectedTools?.includes('github-copilot')
    && (owned.has(GITHUB_COPILOT_MARKER_FILE)
      || existsSync(join(targetDir, GITHUB_COPILOT_MARKER_FILE)))
  const tiersPath = join(targetDir, '.ai', 'skills', 'tiers.json')
  try {
    const tiers = JSON.parse(readFileSync(tiersPath, 'utf8')) as { agents?: { ignore?: unknown } }
    if (Array.isArray(tiers.agents?.ignore)
      && tiers.agents.ignore.every((id): id is string => typeof id === 'string')) {
      const ignored = new Set(tiers.agents.ignore)
      return selectableIds.filter((id) =>
        id === 'github-copilot' ? hasGithubCopilotHarness : !ignored.has(id))
    }
  } catch {
    // Fall through to the ownership manifest and existing generated assets.
  }

  const selected = SELECTABLE.filter((tool) => {
    if (tool.id === 'claude-code') {
      return owned.has('CLAUDE.md') || owned.has('.claude/settings.json')
        || existsSync(join(targetDir, 'CLAUDE.md')) || existsSync(join(targetDir, '.claude', 'settings.json'))
    }
    if (tool.id === 'codex') {
      return owned.has('.codex/mcp.json.example') || existsSync(join(targetDir, '.codex', 'mcp.json.example'))
    }
    if (tool.id === 'github-copilot') return hasGithubCopilotHarness
    return owned.has('.cursor/hooks.json') || existsSync(join(targetDir, '.cursor', 'hooks.json'))
  }).map((tool) => tool.id)
  return selected.length > 0 ? selected : null
}

async function promptSelection(ask: AskFn): Promise<string[]> {
  console.log('')
  console.log('🤖  Agentic workflow setup')
  console.log('')
  console.log('   Which AI coding tool will you use with this project?')
  console.log('')
  for (const tool of TOOLS) {
    console.log(`   ${tool.key}. ${tool.label}`)
  }
  console.log('')

  const answer = (await ask('   Enter number(s) separated by comma [1]: ')).trim() || '1'

  if (answer === '6') return ['skip']

  if (answer === '5') {
    const selected: string[] = []
    for (const tool of SELECTABLE) {
      const yn = await ask(`   Include ${tool.label}? [y/N]: `)
      if (yn.toLowerCase() === 'y' || yn.toLowerCase() === 'yes') {
        selected.push(tool.id)
      }
    }
    return selected.length > 0 ? selected : ['skip']
  }

  const keys = answer.split(',').map((s) => s.trim())
  const ids: string[] = []
  for (const key of keys) {
    const tool = TOOLS.find((t) => t.key === key)
    if (tool && tool.id !== 'multiple' && tool.id !== 'skip') {
      ids.push(tool.id)
    }
  }
  return ids.length > 0 ? ids : ['skip']
}

export async function runAgenticSetup(
  targetDir: string,
  ask: AskFn,
  options?: AgenticSetupOptions,
): Promise<void> {
  let selectedIds: string[]

  if (options?.tool) {
    selectedIds = options.tool.split(',').map((t) => t.trim())
  } else if (options?.updateHarness) {
    selectedIds = persistedAgentSelection(targetDir) ?? await promptSelection(ask)
  } else {
    selectedIds = await promptSelection(ask)
  }

  if (selectedIds.includes('skip')) {
    console.log('')
    console.log('   Skipped agentic setup.')
    console.log('')
    return
  }

  const config: AgenticConfig = {
    projectName: basename(targetDir),
    targetDir,
    experimentalHooksValidator: resolveExperimentalHooksValidator(options?.experimentalHooksValidator),
  }

  const stagingDir = mkdtempSync(join(tmpdir(), 'open-mercato-harness-'))
  try {
    const modulesSourcePath = join(targetDir, 'src', 'modules.ts')
    const modulesCandidatePath = join(stagingDir, 'src', 'modules.ts')
    if (existsSync(modulesSourcePath)) {
      ensureDir(modulesCandidatePath)
      copyFileSync(modulesSourcePath, modulesCandidatePath)
    }

    const stagingConfig: AgenticConfig = {
      projectName: config.projectName,
      targetDir: stagingDir,
      experimentalHooksValidator: config.experimentalHooksValidator,
    }
    generateHarness(stagingConfig, selectedIds)
    const conflicts = applyHarnessUpdate(targetDir, stagingDir, {
      force: options?.force,
    })
    if (conflicts.length > 0) {
      console.warn('')
      console.warn('   ⚠ Preserved locally modified harness files:')
      for (const conflict of conflicts) {
        const detail = conflict.candidate
          ? `candidate: ${conflict.candidate}`
          : 'retired asset kept because it has local changes'
        console.warn(`   • ${conflict.path} (${detail})`)
      }
    }
  } finally {
    rmSync(stagingDir, { recursive: true, force: true })
  }

  installSkills(targetDir)

  console.log('')
  console.log('   Agentic setup complete:')
  if (selectedIds.includes('claude-code')) {
    console.log('   ✓ Claude Code — CLAUDE.md, .claude/hooks/, .mcp.json.example')
  }
  if (selectedIds.includes('codex')) {
    console.log('   ✓ Codex — AGENTS.md enforcement rules, .codex/mcp.json.example')
  }
  if (selectedIds.includes('cursor')) {
    console.log('   ✓ Cursor — .cursor/rules/, .cursor/hooks/, .cursor/mcp.json.example')
  }
  if (selectedIds.includes('github-copilot')) {
    console.log('   ✓ GitHub Copilot — .github/copilot-instructions.md, .github/instructions/, .vscode/mcp.json.example')
  }
  if (config.experimentalHooksValidator) {
    console.log('   ✓ Experimental gate-evidence/typecheck validator hooks')
  }
  console.log('')
  console.log('   .ai/agentic.config.json ships preconfigured (GitHub tracker, labels off);')
  console.log('   run /om-setup-agent-pipeline in your agent CLI to tailor labels, QA gate,')
  console.log('   tracker, or validation commands. Re-run `yarn install-skills` anytime to')
  console.log('   refresh the external open-mercato/skills subset.')
  console.log('')
}

function generateHarness(config: AgenticConfig, selectedIds: string[]): void {
  generateShared(config)
  if (selectedIds.includes('claude-code')) generateClaudeCode(config)
  if (selectedIds.includes('codex')) generateCodex(config)
  if (selectedIds.includes('cursor')) generateCursor(config)
  if (selectedIds.includes('github-copilot')) generateGithubCopilot(config)

  enforceGeneratedRootBudget(config)

  persistAgentSelection(config.targetDir, selectedIds)
  finalizeHarnessManifest(config, selectedIds)
}

/** Run after every tool generator has patched AGENTS.md, before the manifest is hashed. */
function enforceGeneratedRootBudget(
  config: AgenticConfig,
  maxBytes: number = STANDALONE_ROOT_TARGET_BYTES,
): boolean {
  const { targetDir } = config
  const selectedModules = selectModuleFactSheets(targetDir, join(GUIDES_DIR, 'modules'))
  return enforceRootInstructionBudget(join(targetDir, 'AGENTS.md'), selectedModules, maxBytes)
}

/**
 * Persist the agent selection so later `yarn install-skills` runs keep honoring
 * it: agents the user did not pick go into `agents.ignore` in tiers.json and
 * never get a skills directory of their own.
 */
function persistAgentSelection(targetDir: string, selectedIds: string[]): void {
  const manifestPath = join(targetDir, '.ai', 'skills', 'tiers.json')
  if (!existsSync(manifestPath)) return
  const ignore = SKILL_MANAGED_AGENT_IDS.filter((id) => !selectedIds.includes(id))
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as Record<string, unknown>
  if (ignore.length > 0) {
    manifest.agents = { ignore }
  } else {
    delete manifest.agents
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
}

function installSkills(targetDir: string): void {
  const installScript = join(targetDir, 'scripts', 'install-skills.mjs')
  if (!existsSync(installScript)) return
  console.log('')
  console.log('   Installing agent skills (local tiers + external open-mercato/skills subset)...')
  const result = spawnSync(process.execPath, [installScript], {
    cwd: targetDir,
    stdio: 'inherit',
    env: { ...process.env, OM_SKILLS_OUTPUT_INDENT: '3' },
  })
  if (result.error || result.status !== 0) {
    console.log('   ⚠ Skill installation did not complete; run `yarn install-skills` inside the app when online.')
  }
}

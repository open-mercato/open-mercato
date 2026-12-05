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

// AST-parse the static `enabledModules` array literal in the scaffolded app's
// src/modules.ts and collect each entry's `id`. Only the static literal is read
// (conditional .push()/spread entries are intentionally not seen — see spec D6).
function tryReadEnabledModuleIds(modulesPath: string): { parsed: boolean; ids: string[] } {
  if (!existsSync(modulesPath)) return { parsed: false, ids: [] }
  try {
    const project = new Project({ useInMemoryFileSystem: true })
    const sourceFile = project.createSourceFile('modules.ts', readFileSync(modulesPath, 'utf-8'))
    const declaration = sourceFile.getVariableDeclaration('enabledModules')
    const arrayLiteral = declaration?.getInitializerIfKind(SyntaxKind.ArrayLiteralExpression)
    if (!arrayLiteral) return { parsed: false, ids: [] }
    const ids: string[] = []
    for (const element of arrayLiteral.getElements()) {
      const objectLiteral = element.asKind(SyntaxKind.ObjectLiteralExpression)
      if (!objectLiteral) continue
      const idProperty = objectLiteral.getProperty('id')?.asKind(SyntaxKind.PropertyAssignment)
      const idValue = idProperty?.getInitializerIfKind(SyntaxKind.StringLiteral)?.getLiteralValue()
      if (idValue) ids.push(idValue)
    }
    return { parsed: true, ids }
  } catch {
    return { parsed: false, ids: [] }
  }
}

export function readEnabledModuleIds(modulesPath: string): string[] {
  return tryReadEnabledModuleIds(modulesPath).ids
}

// Resolve which per-module fact-sheets to ship: the intersection of the bundled
// fact-sheets (the D5 allowlist, materialized by build.mjs) with the app's enabled
// modules. Falls back to the full bundled set when the enabled set cannot be read
// (R5 — degraded, never empty).
export function selectModuleFactSheets(targetDir: string, modulesSubdir: string): string[] {
  const available = existsSync(modulesSubdir)
    ? readdirSync(modulesSubdir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(join(modulesSubdir, entry.name, 'index.md')))
        .map((entry) => entry.name)
    : []
  if (available.length === 0) return []
  const parsed = tryReadEnabledModuleIds(join(targetDir, 'src', 'modules.ts'))
  if (!parsed.parsed) return available
  const enabled = new Set(parsed.ids)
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
  // module set. The combined v1/v2 facts and disabled local-reference projections
  // are copied as-is so source-present reference modules remain readable without activation.
  if (existsSync(GUIDES_DIR)) {
    const guidesDestDir = join(targetDir, '.ai', 'guides')
    for (const file of readdirSync(GUIDES_DIR)) {
      if (file.endsWith('.md')) {
        const destPath = join(guidesDestDir, file)
        ensureDir(destPath)
        copyFileSync(join(GUIDES_DIR, file), destPath)
      }
    }

    const moduleFactsPath = join(GUIDES_DIR, 'module-facts.json')
    if (existsSync(moduleFactsPath)) {
      const destPath = join(guidesDestDir, 'module-facts.json')
      ensureDir(destPath)
      copyFileSync(moduleFactsPath, destPath)
    }

    const moduleFactsV2Path = join(GUIDES_DIR, 'module-facts.v2.json')
    if (existsSync(moduleFactsV2Path)) {
      const destPath = join(guidesDestDir, 'module-facts.v2.json')
      ensureDir(destPath)
      copyFileSync(moduleFactsV2Path, destPath)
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
      copyTree(join(modulesSubdir, moduleId), join(guidesDestDir, 'modules', moduleId), config)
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

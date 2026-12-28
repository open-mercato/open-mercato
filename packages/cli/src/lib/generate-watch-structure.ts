import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript-js'
import { databaseDeclarationsPlugin } from './generators/database-declarations'
import { parsedSourceHasNamedExport } from './generators/source-exports'
import {
  MODULE_CODE_EXTENSIONS,
  SCAN_CONFIGS,
  resolveStandaloneSourceMirrorBase,
  scanModuleDir,
  stripModuleCodeExtension,
  type ModuleRoots,
  type ScanConfig,
  type ScannedFile,
} from './generators/scanner'
import type {
  GenerateWatchCategory, GenerateWatchChange, GenerateWatchRecord, GenerateWatchSnapshot,
} from './generate-watch-plan'

type InputKind = { category: GenerateWatchCategory; extensionId?: string }
type WatchRoots = ModuleRoots & { moduleId?: string; from?: string }
export type GenerateWatchStructureOptions = {
  modulesFile: string
  moduleRoots: WatchRoots[]
  /** Dependency/configuration inputs whose changes require a conservative full generation. */
  additionalInputs?: string[]
  /** Inputs consumed specifically by OpenAPI generation. */
  openapiInputs?: string[]
  cacheProviderInputs?: string[]
  kmsDriverInputs?: string[]
  ocrProviderInputs?: string[]
  queueProviderInputs?: string[]
  backupStorageProviderInputs?: string[]
  storageProviderInputs?: string[]
  searchTokenProviderInputs?: string[]
  fulltextProviderInputs?: string[]
  schedulerProviderInputs?: string[]
  rateLimitAdmissionProviderInputs?: string[]
  rateLimitProviderInputs?: string[]
  eventTransportProviderInputs?: string[]
  vectorProviderInputs?: string[]
  /** Candidate package manifests consumed specifically by web-research adapter discovery. */
  webResearchAdapterInputs?: string[]
  /** Adapter discovery failures that make this capture non-authoritative. */
  webResearchAdapterFullReasons?: readonly string[]
}

/**
 * Facts derived from one stat identity of a tracked file. Source text and parsed
 * ASTs are capture-local; only these small extracted values outlive a capture.
 */
type CachedStructureFile = {
  identity: string
  fingerprint: string
  parseFailed?: true
  pageFingerprint?: string | null
  imports?: { specifiers: string[]; uncertain: boolean }
  pluginConventions?: string[] | null
  supervisorOverride?: boolean
}

type GenerateWatchStructureCacheState = {
  files: Map<string, CachedStructureFile>
}

declare const generateWatchStructureCacheBrand: unique symbol
export type GenerateWatchStructureCache = {
  readonly [generateWatchStructureCacheBrand]: true
}

const cacheStates = new WeakMap<GenerateWatchStructureCache, GenerateWatchStructureCacheState>()

export function createGenerateWatchStructureCache(): GenerateWatchStructureCache {
  const cache = {} as GenerateWatchStructureCache
  cacheStates.set(cache, { files: new Map() })
  return cache
}

const REGISTRY_CONVENTIONS = [
  'index', 'acl', 'setup', 'runtime', 'encryption', 'data-exit', 'privacy', 'ce', 'integration', 'vector',
  'data/extensions', 'data/fields',
]
const EXTENSION_CONVENTIONS: Readonly<Record<string, string>> = {
  notifications: 'registry.notifications',
  'notifications.client': 'registry.notifications',
  'notifications.handlers': 'registry.notifications',
  'message-types': 'registry.messages',
  'message-objects': 'registry.messages',
  'ai-tools': 'registry.ai-tools',
  'ai-agents': 'registry.ai-agents',
  analytics: 'registry.analytics',
  translations: 'registry.translatable-fields',
  workflows: 'registry.workflows',
  'tour-anchors': 'registry.tour-anchors',
  'guided-tours': 'registry.guided-tours',
  'inbox-actions': 'registry.inbox-actions',
  'data/enrichers': 'registry.enrichers',
  'data/guards': 'registry.guards',
  'api/interceptors': 'registry.interceptors',
  'commands/interceptors': 'registry.command-interceptors',
  'widgets/components': 'registry.component-overrides',
  'frontend/middleware': 'registry.page-middleware',
  'backend/middleware': 'registry.page-middleware',
}

// These two policies mirror the registry's command/legacy-API scans; all other
// directory discovery is shared with the generator through SCAN_CONFIGS.
const COMMAND_SCAN_CONFIG: ScanConfig = {
  folder: 'commands',
  include: (name) => MODULE_CODE_EXTENSIONS.some((extension) => name.endsWith(extension))
    && !name.endsWith('.d.ts') && !/\.(test|spec)\.[jt]sx?$/.test(name)
    && !['index', 'shared', 'factory'].includes(stripModuleCodeExtension(name)),
}
const LEGACY_API_SCAN_CONFIGS: ScanConfig[] = ['get', 'post', 'put', 'patch', 'delete'].map((method) => ({
  folder: `api/${method}`,
  include: (name) => /\.[jt]s$/.test(name) && !/\.(test|spec)\.[jt]s$/.test(name),
}))

function checksum(value: string): string {
  return crypto.createHash('md5').update(value).digest('hex')
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
    || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression
  return node
}

/** Read only static declaration data; never execute a plugin to watch it. */
function pluginConventions(file: ts.SourceFile): string[] | null {
  const declarations = new Map<string, ts.Expression>()
  let exported: ts.Expression | undefined
  for (const statement of file.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.initializer) {
          declarations.set(declaration.name.text, declaration.initializer)
          if (declaration.name.text === 'generatorPlugins'
            && statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
            exported = declaration.initializer
          }
        }
      }
    } else if (ts.isExportAssignment(statement)) {
      exported ??= statement.expression
    } else if (ts.isImportDeclaration(statement)) {
      if (!statement.importClause?.isTypeOnly) return null
    } else if (!ts.isFunctionDeclaration(statement) && !ts.isInterfaceDeclaration(statement)
      && !ts.isTypeAliasDeclaration(statement) && !ts.isEmptyStatement(statement)) return null
  }
  if (!exported) return null
  const resolve = (expression: ts.Expression, seen = new Set<string>()): ts.Expression | null => {
    const node = unwrap(expression)
    if (!ts.isIdentifier(node)) return node
    if (seen.has(node.text)) return null
    seen.add(node.text)
    const value = declarations.get(node.text)
    return value ? resolve(value, seen) : null
  }
  const plugins = resolve(exported)
  if (!plugins || !ts.isArrayLiteralExpression(plugins)) return null
  const conventions: string[] = []
  for (const element of plugins.elements) {
    const plugin = resolve(element)
    if (!plugin || !ts.isObjectLiteralExpression(plugin)) return null
    let convention: string | undefined
    for (const property of plugin.properties) {
      if (ts.isSpreadAssignment(property) || ts.isComputedPropertyName(property.name)) return null
      if (property.name.getText(file).replace(/^['"]|['"]$/g, '') !== 'conventionFile') continue
      const value = ts.isPropertyAssignment(property) ? resolve(property.initializer) : null
      if (!value || !ts.isStringLiteralLike(value)) return null
      convention = value.text
    }
    if (!convention) return null
    conventions.push(convention)
  }
  return conventions
}

/** `null` when the page exports metadata (content fingerprint applies); otherwise its default-export marker. */
function pageFingerprint(parsed: ts.SourceFile): string | null {
  const metadata = parsed.statements.some((statement) => {
    if (ts.isExportDeclaration(statement)) {
      return !statement.exportClause || (ts.isNamedExports(statement.exportClause)
        && statement.exportClause.elements.some((element) => element.name.text === 'metadata'))
    }
    if (!ts.canHaveModifiers(statement)
      || !ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) return false
    if (ts.isVariableStatement(statement)) {
      return statement.declarationList.declarations.some((declaration) => /\bmetadata\b/.test(declaration.name.getText(parsed)))
    }
    return (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name?.text === 'metadata'
  })
  if (metadata) return null
  const hasDefault = parsed.statements.some((statement) =>
    (ts.isExportAssignment(statement) && !statement.isExportEquals)
    || (ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword))
    || (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)
      && statement.exportClause.elements.some((element) => element.name.text === 'default')),
  )
  return `page:default:${hasDefault}:generateMetadata:${parsedSourceHasNamedExport(parsed, 'generateMetadata')}`
}

const SUPERVISOR_OVERRIDE_CALLS = ['applyWorkerOverrides', 'applyCliOverrides']

function declaresSupervisorOverride(parsed: ts.SourceFile): boolean {
  const direct = new Set<string>()
  const namespaces = new Set<string>()
  for (const statement of parsed.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier)
      || statement.moduleSpecifier.text !== '@open-mercato/shared/modules/overrides') continue
    const bindings = statement.importClause?.namedBindings
    if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text)
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        if (SUPERVISOR_OVERRIDE_CALLS.includes(element.propertyName?.text ?? element.name.text)) direct.add(element.name.text)
      }
    }
  }
  let found = false
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const expression = node.expression
      if (ts.isIdentifier(expression) && direct.has(expression.text)) found = true
      if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression)
        && namespaces.has(expression.expression.text)
        && SUPERVISOR_OVERRIDE_CALLS.includes(expression.name.text)) found = true
    }
    if (!found) ts.forEachChild(node, visit)
  }
  visit(parsed)
  return found
}

/** Module specifiers evaluated at load time; `uncertain` marks a non-literal import()/require(). */
function staticImports(parsed: ts.SourceFile): { specifiers: string[]; uncertain: boolean } {
  const specifiers: string[] = []
  let uncertain = false
  const visit = (node: ts.Node): void => {
    // Handler/component bodies are not evaluated to discover registrations.
    // Static imports are still tracked, including imports used by metadata.
    if (ts.isFunctionLike(node)) return
    if (ts.isImportDeclaration(node)) {
      if (node.importClause?.isTypeOnly) return
      const bindings = node.importClause?.namedBindings
      if (!node.importClause?.name && bindings && ts.isNamedImports(bindings)
        && bindings.elements.length > 0 && bindings.elements.every((element) => element.isTypeOnly)) return
      if (ts.isStringLiteralLike(node.moduleSpecifier)) specifiers.push(node.moduleSpecifier.text)
      return
    }
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier
      && ts.isStringLiteralLike(node.moduleSpecifier)) specifiers.push(node.moduleSpecifier.text)
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      const argument = node.arguments[0]
      if (argument && ts.isStringLiteralLike(argument)) specifiers.push(argument.text)
      else uncertain = true
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return { specifiers, uncertain }
}

class SnapshotCollector {
  readonly records = new Map<string, GenerateWatchRecord>()
  readonly fullReasons = new Set<string>()
  private readonly stats = new Map<string, fs.Stats | null>()
  private readonly identities = new Map<string, string | null>()
  readonly uncertainDependencies = new Set<string>()
  readonly uncertainPluginDescriptors = new Set<string>()
  private readonly dependencySeeds = new Map<string, Map<string, InputKind>>()
  readonly inspectedCachePaths = new Set<string>()
  private readonly sources = new Map<string, string>()
  private readonly parsedFiles = new Map<string, ts.SourceFile>()

  constructor(private readonly cache: GenerateWatchStructureCacheState) {}

  private identity(file: string): string | null {
    if (!this.identities.has(file)) this.stat(file)
    return this.identities.get(file) ?? null
  }

  private seedDependency(file: string, kind: InputKind): void {
    const identity = `${kind.category}:${kind.extensionId ?? ''}`
    const kinds = this.dependencySeeds.get(file) ?? new Map<string, InputKind>()
    kinds.set(identity, kind)
    this.dependencySeeds.set(file, kinds)
  }

  stat(file: string): fs.Stats | null {
    if (this.stats.has(file)) return this.stats.get(file) ?? null
    try {
      const stat = fs.statSync(file)
      const identity = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':')
      this.stats.set(file, stat)
      this.identities.set(file, identity)
      return stat
    } catch (error) {
      if (!isMissing(error)) this.fullReasons.add(`Cannot inspect generator input: ${file}`)
      this.stats.set(file, null)
      this.identities.set(file, null)
      return null
    }
  }

  /** Stat-keyed cache entry for a readable file; unchanged identities are never re-read. */
  entry(file: string): CachedStructureFile | null {
    const stat = this.stat(file)
    const identity = this.identity(file)
    if (!stat?.isFile() || !identity) {
      this.fullReasons.add(`Cannot read generator input: ${file}`)
      return null
    }
    this.inspectedCachePaths.add(file)
    const cached = this.cache.files.get(file)
    if (cached?.identity === identity) return cached
    const source = this.readSource(file)
    if (source === null) return null
    const entry: CachedStructureFile = { identity, fingerprint: checksum(source) }
    this.cache.files.set(file, entry)
    return entry
  }

  private readSource(file: string): string | null {
    const known = this.sources.get(file)
    if (known !== undefined) return known
    try {
      const source = fs.readFileSync(file, 'utf8')
      this.sources.set(file, source)
      return source
    } catch {
      this.fullReasons.add(`Cannot read generator input: ${file}`)
      return null
    }
  }

  /** Capture-local AST for a file whose cached facts are missing; parse failures are cached per identity. */
  parsed(file: string, entry: CachedStructureFile): ts.SourceFile | null {
    if (entry.parseFailed) {
      this.fullReasons.add(`Cannot parse generator input: ${file}`)
      return null
    }
    const known = this.parsedFiles.get(file)
    if (known) return known
    const source = this.readSource(file)
    if (source === null) return null
    let parsed: ts.SourceFile
    try {
      parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
    } catch {
      this.fullReasons.add(`Cannot parse generator input: ${file}`)
      return null
    }
    const diagnostics = (parsed as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics
    if (diagnostics?.length) {
      entry.parseFailed = true
      this.fullReasons.add(`Cannot parse generator input: ${file}`)
      return null
    }
    this.parsedFiles.set(file, parsed)
    return parsed
  }

  record(key: string, file: string, kind: InputKind, fingerprint: string): void {
    this.records.set(key, { key, path: file, ...kind, fingerprint })
  }

  file(key: string, file: string, kind: InputKind, mode: 'content' | 'page' | 'membership' | 'stat' = 'content'): void {
    if (!this.stat(file)?.isFile()) return
    if (mode === 'membership') {
      this.record(key, file, kind, 'present')
      return
    }
    if (mode === 'stat') {
      this.record(key, file, kind, this.identity(file) ?? 'present')
      return
    }
    const entry = this.entry(file)
    if (!entry) {
      this.record(key, file, kind, 'unreadable')
      return
    }
    if (mode === 'page') {
      if (entry.pageFingerprint === undefined) {
        const parsed = this.parsed(file, entry)
        if (!parsed) {
          this.record(key, file, kind, 'unparseable')
          return
        }
        entry.pageFingerprint = pageFingerprint(parsed)
      }
      if (entry.pageFingerprint !== null) {
        this.record(key, file, kind, entry.pageFingerprint)
        return
      }
    }
    this.record(key, file, kind, entry.fingerprint)
    if (/\.[cm]?[jt]sx?$/.test(file)) this.seedDependency(file, kind)
  }

  codeFile(base: string, relativePath: string): string | null {
    const stripped = stripModuleCodeExtension(relativePath)
    const candidates = [relativePath, ...MODULE_CODE_EXTENSIONS.map((extension) => `${stripped}${extension}`)]
    for (const candidate of candidates) {
      const file = path.join(base, candidate)
      if (this.stat(file)?.isFile()) return file
    }
    return null
  }

  scan(roots: ModuleRoots, config: ScanConfig): ScannedFile[] {
    try {
      return scanModuleDir(roots, config)
    } catch {
      this.fullReasons.add(`Cannot scan generator inputs: ${roots.appBase}, ${roots.pkgBase}/${config.folder}`)
      return []
    }
  }

  entries(directory: string): fs.Dirent[] {
    if (!this.stat(directory)?.isDirectory()) return []
    try {
      return fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    } catch {
      this.fullReasons.add(`Cannot scan generator inputs: ${directory}`)
      return []
    }
  }

  pair(identity: string, roots: ModuleRoots, relativePath: string, kind: InputKind, mode: 'content' | 'page' = 'content'): string[] {
    const sourceBase = resolveStandaloneSourceMirrorBase(roots.pkgBase) ?? roots.pkgBase
    const app = this.codeFile(roots.appBase, relativePath)
    const source = app ?? this.codeFile(sourceBase, relativePath)
    // Conventions retain stale compiled inputs after source deletion. Directory
    // scans still enumerate only the authoritative source mirror before pairing.
    const runtime = !app && sourceBase !== roots.pkgBase
      ? this.codeFile(roots.pkgBase, stripModuleCodeExtension(relativePath))
      : source
    const primary = source ?? runtime
    if (!primary) return []
    const logical = stripModuleCodeExtension(relativePath).replace(/\\/g, '/')
    const key = `${identity}:${kind.category}:${kind.extensionId ?? ''}:${logical}`
    if (source) this.file(`${key}:source`, source, kind, mode)
    if (runtime && runtime !== source) this.file(`${key}:runtime`, runtime, kind, mode)
    // Physical ownership is part of the fingerprint even for identical bytes.
    this.record(`${key}:authority`, primary, kind, JSON.stringify([source, runtime]))
    return source && runtime && runtime !== source ? [source, runtime] : [primary]
  }

  tree(identity: string, directory: string, kind: InputKind, skipTests = true): void {
    for (const entry of this.entries(directory)) {
      if (skipTests && (entry.name === '__tests__' || entry.name === '__mocks__')) continue
      const file = path.join(directory, entry.name)
      if (entry.isDirectory()) this.tree(identity, file, kind, skipTests)
      else if (entry.isFile()) this.file(`${identity}:${file}`, file, kind)
    }
  }

  supervisor(appSource: string): void {
    const pending = [appSource]
    let found = false
    while (pending.length > 0 && !found) {
      const directory = pending.pop()!
      for (const entry of this.entries(directory)) {
        const file = path.join(directory, entry.name)
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__' && entry.name !== 'node_modules') pending.push(file)
          continue
        }
        if (!/\.[cm]?tsx?$/.test(entry.name) || /(?:^|\.)test\.[cm]?tsx?$/.test(entry.name)) continue
        const cached = this.entry(file)
        if (!cached) continue
        if (cached.supervisorOverride === undefined) {
          if (!this.readSource(file)?.includes('@open-mercato/shared/modules/overrides')) {
            cached.supervisorOverride = false
            continue
          }
          const parsed = this.parsed(file, cached)
          if (!parsed) continue
          cached.supervisorOverride = declaresSupervisorOverride(parsed)
        }
        if (cached.supervisorOverride) {
          found = true
          break
        }
      }
    }
    this.record('supervisor-overrides', appSource, { category: 'registry-convention', extensionId: 'supervisor' }, String(found))
  }

  dependencies(appSource: string): void {
    const visited = new Set<string>()
    const pending = [...this.dependencySeeds]
      .flatMap(([file, kinds]) => [...kinds.entries()].map(([identity, kind]) => ({ file, identity, kind })))
      .sort((left, right) => right.file.localeCompare(left.file) || right.identity.localeCompare(left.identity))
    while (pending.length > 0) {
      const { file, identity, kind } = pending.pop()!
      const visitKey = `${identity}:${file}`
      if (visited.has(visitKey)) continue
      visited.add(visitKey)
      const cached = this.entry(file)
      if (!cached) continue
      if (!cached.imports) {
        const parsed = this.parsed(file, cached)
        if (!parsed) continue
        cached.imports = staticImports(parsed)
      }
      if (cached.imports.uncertain) this.uncertainDependencies.add(file)
      const imports = cached.imports.specifiers
      for (const specifier of imports) {
        if (!specifier.startsWith('.') && !specifier.startsWith('@/')) continue
        const target = specifier.startsWith('@/')
          ? path.join(appSource, specifier.slice(2)) : path.resolve(path.dirname(file), specifier)
        const resolved = this.codeFile(path.dirname(target), path.basename(target))
          ?? this.codeFile(target, 'index')
        const dependencyKey = `dependency:${identity}:${file}:${target}`
        if (!resolved) {
          // Keep an absence record so a newly supplied helper invalidates the plan.
          this.record(dependencyKey, target, kind, 'missing')
          continue
        }
        // A generator's own outputs must not feed back into its watcher baseline.
        if (resolved.includes(`${path.sep}.mercato${path.sep}`) || resolved.includes(`${path.sep}generated${path.sep}`)) continue
        const fingerprint = this.entry(resolved)?.fingerprint ?? 'unreadable'
        this.record(dependencyKey, resolved, kind, `${resolved}:${fingerprint}`)
        if (/\.[cm]?[jt]sx?$/.test(resolved)) pending.push({ file: resolved, identity, kind })
      }
    }
  }
}

function addModule(collector: SnapshotCollector, roots: WatchRoots, index: number, plugins: Set<string>): void {
  const distMarker = `${path.sep}dist${path.sep}modules${path.sep}`
  const distIndex = roots.pkgBase.lastIndexOf(distMarker)
  if (distIndex >= 0) {
    const packageRoot = roots.pkgBase.slice(0, distIndex)
    collector.stat(path.join(packageRoot, 'src', 'modules', roots.pkgBase.slice(distIndex + distMarker.length)))
  }
  const sourceBase = resolveStandaloneSourceMirrorBase(roots.pkgBase) ?? roots.pkgBase
  const identity = `module:${index}:${roots.moduleId ?? path.basename(roots.appBase)}:${roots.appBase}:${roots.pkgBase}`
  collector.record(`${identity}:roots`, roots.appBase, { category: 'configuration' }, JSON.stringify([
    Object.entries(roots).sort(([left], [right]) => left.localeCompare(right)), sourceBase,
    collector.stat(roots.appBase)?.isDirectory() ?? false, collector.stat(roots.pkgBase)?.isDirectory() ?? false,
  ]))
  const convention = (relativePath: string, kind: InputKind) => collector.pair(identity, roots, `${relativePath}.ts`, kind)
  for (const relativePath of REGISTRY_CONVENTIONS) convention(relativePath, { category: 'registry-convention' })
  // Section definitions can change shared field sets, route manifests, and OpenAPI together.
  convention('form-sections', { category: 'configuration' })
  for (const [relativePath, extensionId] of Object.entries(EXTENSION_CONVENTIONS)) {
    convention(relativePath, { category: 'extension', extensionId })
  }
  collector.pair(identity, roots, 'widgets/payments/client.tsx', { category: 'extension', extensionId: 'registry.notifications' })
  for (const category of ['cli', 'di', 'instrumentation', 'search', 'events'] as const) convention(category, { category })
  convention('widgets/injection-table', { category: 'injection-widgets' })
  for (const descriptor of convention('generators', { category: 'generator-plugin' })) {
    const cached = collector.entry(descriptor)
    if (cached && cached.pluginConventions === undefined) {
      const parsed = collector.parsed(descriptor, cached)
      if (parsed) cached.pluginConventions = pluginConventions(parsed)
    }
    const discovered = cached?.pluginConventions ?? null
    if (discovered === null) collector.uncertainPluginDescriptors.add(descriptor)
    else for (const file of discovered) plugins.add(file)
  }

  // Entity generators use direct app/package candidates, including legacy db and
  // override/schema fallbacks, rather than resolveModuleFile's source authority.
  for (const base of new Set([roots.appBase, roots.pkgBase, sourceBase])) {
    for (const directory of ['data', 'db']) {
      for (const stem of ['entities.override', 'entities', 'schema']) {
        for (const extension of MODULE_CODE_EXTENSIONS) {
          const file = path.join(base, directory, `${stem}${extension}`)
          collector.file(`${identity}:entities:${file}`, file, { category: 'entities' })
        }
      }
    }
  }
  if (distIndex >= 0) {
    const packageRoot = roots.pkgBase.slice(0, distIndex)
    const direct = path.join(packageRoot, 'generated')
    collector.record(`${identity}:package-entities-direct-root`, direct, { category: 'entities' },
      collector.stat(direct)?.isDirectory() ? 'directory' : 'missing')
    const generated = collector.stat(direct)?.isDirectory() ? direct : path.join(packageRoot, 'dist', 'generated')
    collector.record(`${identity}:package-entities-root`, generated, { category: 'entities' }, generated)
    for (const extension of ['.ts', '.js']) {
      const ids = path.join(generated, `entities.ids.generated${extension}`)
      collector.file(`${identity}:package-entities:${ids}`, ids, { category: 'entities' })
      for (const entry of collector.entries(path.join(generated, 'entities'))) {
        if (!entry.isDirectory()) continue
        const fields = path.join(generated, 'entities', entry.name, `index${extension}`)
        collector.file(`${identity}:package-entities:${fields}`, fields, { category: 'entities' })
      }
    }
  }
  const scans: Array<[ScanConfig, GenerateWatchCategory]> = [
    [SCAN_CONFIGS.apiRoutes, 'api-route'], [SCAN_CONFIGS.apiPlainFiles, 'api-route'],
    ...LEGACY_API_SCAN_CONFIGS.map((config): [ScanConfig, GenerateWatchCategory] => [config, 'api-route']),
    [COMMAND_SCAN_CONFIG, 'commands'], [SCAN_CONFIGS.subscribers, 'subscribers'],
    [SCAN_CONFIGS.workers, 'workers'], [SCAN_CONFIGS.dashboardWidgets, 'dashboard-widgets'],
    [SCAN_CONFIGS.injectionWidgets, 'injection-widgets'],
    [SCAN_CONFIGS.frontendPages, 'frontend-page'], [SCAN_CONFIGS.backendPages, 'backend-page'],
  ]
  for (const [config, category] of scans) {
    for (const scanned of collector.scan(roots, config)) {
      const relativePath = `${config.folder}/${scanned.relPath}`
      // Exact conventions in route/page directories are not route registrations.
      if (EXTENSION_CONVENTIONS[stripModuleCodeExtension(relativePath)]) continue
      const page = category === 'frontend-page' || category === 'backend-page'
      const files = collector.pair(identity, roots, relativePath, { category }, page ? 'page' : 'content')
      if (!page) continue
      for (const file of files) {
        const stem = stripModuleCodeExtension(path.basename(file))
        for (const candidate of [stem === 'page' ? 'page.meta' : `${stem}.meta`, 'meta']) {
          const metadata = collector.codeFile(path.dirname(file), candidate)
          if (metadata) collector.file(`${identity}:${category}:metadata:${metadata}`, metadata, { category })
        }
      }
    }
  }
  for (const base of new Set([sourceBase, roots.appBase])) {
    const directory = path.join(base, 'i18n')
    for (const entry of collector.entries(directory)) {
      if (!entry.isFile() || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*\.json$/.test(entry.name)) continue
      const file = path.join(directory, entry.name)
      collector.file(`${identity}:i18n:${file}`, file, { category: 'i18n' }, 'membership')
      if (base === sourceBase && sourceBase !== roots.pkgBase) {
        const runtime = path.join(roots.pkgBase, 'i18n', entry.name)
        collector.file(`${identity}:i18n:runtime:${runtime}`, runtime, { category: 'i18n' }, 'membership')
      }
    }
    collector.tree(`${identity}:agents`, path.join(base, 'agents'), { category: 'extension', extensionId: 'registry.agent-files' })
  }
}

export function collectGenerateWatchStructureSnapshot(
  options: GenerateWatchStructureOptions,
  cache?: GenerateWatchStructureCache,
): GenerateWatchSnapshot {
  const cacheState = cache ? cacheStates.get(cache) : { files: new Map<string, CachedStructureFile>() }
  if (!cacheState) throw new TypeError('Invalid generate watch structure cache')
  const collector = new SnapshotCollector(cacheState)
  for (const reason of options.webResearchAdapterFullReasons ?? []) collector.fullReasons.add(reason)
  collector.file(`configuration:${options.modulesFile}`, options.modulesFile, { category: 'configuration' })
  const plugins = new Set([databaseDeclarationsPlugin.conventionFile])
  options.moduleRoots.forEach((roots, index) => addModule(collector, roots, index, plugins))
  options.moduleRoots.forEach((roots, index) => {
    const identity = `module:${index}:${roots.moduleId ?? path.basename(roots.appBase)}:${roots.appBase}:${roots.pkgBase}`
    for (const relativePath of plugins) collector.pair(identity, roots, relativePath, { category: 'generator-plugin' })
  })
  const knownInputs = new Map<string, GenerateWatchRecord>()
  for (const record of collector.records.values()) {
    if (record.category !== 'configuration') knownInputs.set(record.path, record)
  }
  const ordered = (inputs: readonly string[] | undefined) =>
    [...new Set(inputs ?? [])].sort((left, right) => left < right ? -1 : left > right ? 1 : 0)
  for (const input of ordered(options.additionalInputs)) {
    if (knownInputs.has(input)) continue
    const stat = collector.stat(input)
    if (stat?.isFile()) collector.file(`configuration:${input}`, input, { category: 'configuration' })
    else collector.record(`configuration:${input}`, input, { category: 'configuration' }, stat?.isDirectory() ? 'directory' : 'missing')
  }
  const addSpecializedInputs = (
    inputs: readonly string[] | undefined,
    kind: InputKind,
    keyPrefix: string,
    mode: 'content' | 'stat' | 'membership' = 'content',
  ) => {
    for (const input of ordered(inputs)) {
      const stat = collector.stat(input)
      if (stat?.isFile()) collector.file(`${keyPrefix}:${input}`, input, kind, mode)
      else collector.record(`${keyPrefix}:${input}`, input, kind, stat?.isDirectory() ? 'directory' : 'missing')
    }
  }
  addSpecializedInputs(options.openapiInputs, { category: 'openapi' }, 'openapi-input')
  addSpecializedInputs(
    options.webResearchAdapterInputs,
    { category: 'web-research-adapters' },
    'web-research-adapter-input',
    'stat',
  )
  addSpecializedInputs(options.cacheProviderInputs, { category: 'cache-providers' }, 'cache-provider-input', 'membership')
  addSpecializedInputs(options.kmsDriverInputs, { category: 'kms-drivers' }, 'kms-driver-input', 'membership')
  addSpecializedInputs(options.ocrProviderInputs, { category: 'ocr-providers' }, 'ocr-provider-input', 'membership')
  addSpecializedInputs(options.queueProviderInputs, { category: 'queue-providers' }, 'queue-provider-input', 'membership')
  addSpecializedInputs(options.backupStorageProviderInputs, { category: 'backup-storage-providers' }, 'backup-storage-provider-input', 'membership')
  addSpecializedInputs(options.storageProviderInputs, { category: 'storage-providers' }, 'storage-provider-input', 'membership')
  addSpecializedInputs(options.searchTokenProviderInputs, { category: 'search-token-providers' }, 'search-token-provider-input', 'membership')
  addSpecializedInputs(options.fulltextProviderInputs, { category: 'fulltext-providers' }, 'fulltext-provider-input', 'membership')
  addSpecializedInputs(options.schedulerProviderInputs, { category: 'scheduler-providers' }, 'scheduler-provider-input', 'membership')
  addSpecializedInputs(options.rateLimitAdmissionProviderInputs, { category: 'rate-limit-admission-providers' }, 'rate-limit-admission-provider-input', 'membership')
  addSpecializedInputs(options.rateLimitProviderInputs, { category: 'rate-limit-providers' }, 'rate-limit-provider-input', 'membership')
  addSpecializedInputs(options.eventTransportProviderInputs, { category: 'event-transport-providers' }, 'event-transport-provider-input', 'membership')
  addSpecializedInputs(options.vectorProviderInputs, { category: 'vector-providers' }, 'vector-provider-input', 'membership')
  collector.supervisor(path.dirname(options.modulesFile))
  collector.dependencies(path.dirname(options.modulesFile))
  // A dynamic descriptor is valid source, not a transient failed capture. Until
  // its dependencies can be proven, watch all potential module contributions.
  // Changes require a full suite, but an unchanged successful baseline is clean.
  if (collector.uncertainPluginDescriptors.size > 0 || collector.uncertainDependencies.size > 0) {
    const category = collector.uncertainPluginDescriptors.size > 0 ? 'generator-plugin' : 'unknown'
    for (const roots of options.moduleRoots) {
      for (const base of new Set([roots.appBase, roots.pkgBase, resolveStandaloneSourceMirrorBase(roots.pkgBase)])) {
        if (base) collector.tree(`uncertain-dependencies:${base}`, base, { category }, false)
      }
    }
    for (const descriptor of collector.uncertainPluginDescriptors) {
      collector.record(`uncertain-plugin:${descriptor}`, descriptor, { category: 'generator-plugin' }, 'unresolved-conventions')
    }
    for (const dependency of collector.uncertainDependencies) {
      collector.record(`uncertain-dependency:${dependency}`, dependency, { category: 'unknown' }, 'unresolved-import')
    }
  }
  const records = new Map([...collector.records].sort(([left], [right]) => left.localeCompare(right)))
  const fullReasons = [...collector.fullReasons].sort((left, right) => left < right ? -1 : left > right ? 1 : 0)
  if (fullReasons.length === 0) {
    for (const cachedPath of cacheState.files.keys()) {
      if (!collector.inspectedCachePaths.has(cachedPath)) cacheState.files.delete(cachedPath)
    }
  }
  return {
    checksum: checksum(JSON.stringify([[...records.values()], fullReasons])),
    records,
    fullReasons,
  }
}

export function diffGenerateWatchStructureSnapshots(
  previous: GenerateWatchSnapshot,
  next: GenerateWatchSnapshot,
): GenerateWatchChange[] {
  const changes: GenerateWatchChange[] = []
  for (const key of [...new Set([...previous.records.keys(), ...next.records.keys()])].sort((left, right) => left < right ? -1 : left > right ? 1 : 0)) {
    const before = previous.records.get(key)
    const after = next.records.get(key)
    if (before && after && before.fingerprint === after.fingerprint && before.path === after.path
      && before.category === after.category && before.extensionId === after.extensionId) continue
    const record = after ?? before!
    changes.push({
      key, kind: !before ? 'add' : !after ? 'delete' : 'change',
      category: record.category, path: record.path,
      ...(record.extensionId ? { extensionId: record.extensionId } : {}),
    })
  }
  return changes
}

/** Legacy callers intentionally receive only the opaque snapshot checksum. */
export function calculateGenerateWatchStructureChecksum(options: GenerateWatchStructureOptions): string {
  return collectGenerateWatchStructureSnapshot(options).checksum
}

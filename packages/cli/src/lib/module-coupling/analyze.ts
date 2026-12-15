import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript-js'
import { resolveModuleRequirement } from '@open-mercato/shared/modules/module-locators'
import { extractModuleFacts } from '../generators/module-facts'
import { resolveIndexedModule, type IndexedModule } from '../module-index'
import { resolveModuleDependenciesForSpec } from '../testing/integration-discovery'

export const PLATFORM_KERNEL = ['auth', 'directory', 'api_keys'] as const
const kernel = new Set<string>(PLATFORM_KERNEL)
const excludedDirectories = new Set(['__tests__', '__mocks__', '__benchmarks__', 'migrations', 'i18n', 'node_modules'])
const testsOrGenerated = /(?:\.(?:test|generated|d)\.[cm]?[jt]sx?)$/

export type CouplingRule = 'R1' | 'R2' | 'R4' | 'R5'
type ReferenceKind = 'import' | 'api-path' | 'page-path' | 'feature' | 'di-token'
type Reference = { kind: ReferenceKind; value: string; file: string; line: number; partial: boolean }
export type CouplingFinding = {
  rule: CouplingRule
  module: string
  target: string
  message: string
  kind?: ReferenceKind
  file: string
  line?: number
}
export type DanglingReference = Reference & { module: string }
export type MissingContribution = { module: string; spotId: string; minimum: number; count: number; file: string; line: number }
export type CouplingReport = {
  findings: CouplingFinding[]
  dangling: DanglingReference[]
  contributions: MissingContribution[]
}

type ParsedFile = { relative: string; absolute: string; source: ts.SourceFile }
type AnalyzedModule = {
  entry: IndexedModule
  files: ParsedFile[]
  features: Set<string>
  tokens: Set<string>
  api: Set<string>
  pages: Set<string>
  contributions: ReturnType<typeof extractModuleFacts>['extensionSurfaces']
}
type RouteOwner = { route: string; owner: string; exact: boolean; pattern: RegExp }

function walkFiles(directory: string): string[] {
  if (!fs.existsSync(directory)) return []
  const files: string[] = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (excludedDirectories.has(entry.name) || entry.name.startsWith('.')) continue
    const fullPath = path.join(directory, entry.name)
    if (entry.isDirectory()) files.push(...walkFiles(fullPath))
    else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !testsOrGenerated.test(entry.name)) files.push(fullPath)
  }
  return files
}

function literalValue(node: ts.Node | undefined): string | undefined {
  return node && ts.isStringLiteralLike(node) ? node.text : undefined
}

function fileName(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join('/')
}

function readFiles(roots: string[]): ParsedFile[] {
  const files = new Map<string, ParsedFile>()
  for (const root of roots) {
    for (const absolute of walkFiles(root)) {
      const relative = fileName(root, absolute)
      const identity = relative.replace(/\.[cm]?[jt]sx?$/, '')
      if (files.has(identity)) continue
      const text = fs.readFileSync(absolute, 'utf8')
      files.set(identity, { relative, absolute, source: ts.createSourceFile(absolute, text, ts.ScriptTarget.Latest, true) })
    }
  }
  return [...files.values()].sort((left, right) => left.relative.localeCompare(right.relative))
}

function asApiPath(route: string): string {
  const pathname = route.startsWith('/') ? route : `/${route}`
  return pathname.startsWith('/api/') ? pathname : `/api${pathname}`
}

function staticApiRoute(file: ParsedFile, moduleId: string): string | undefined {
  if (!file.relative.startsWith('api/') || file.relative.includes('/__integration__/')) return undefined
  const handlers = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options'])
  const segments = file.relative.replace(/\.[cm]?[jt]sx?$/, '').split('/').slice(1)
  const first = segments[0]
  const isConventionalRoute = segments.at(-1) === 'route'
  if (isConventionalRoute) segments.pop()
  else if (first && handlers.has(first.toLowerCase())) segments.shift()
  else return undefined
  for (const statement of file.source.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== 'metadata' || !declaration.initializer
        || !ts.isObjectLiteralExpression(declaration.initializer)) continue
      for (const property of declaration.initializer.properties) {
        if (!ts.isPropertyAssignment(property)) continue
        const name = propertyText(property.name)
        const value = literalValue(property.initializer)
        if (name === 'path' && value) return asApiPath(value)
      }
    }
  }
  return asApiPath([moduleId, ...segments].join('/'))
}

function analyzeModule(entry: IndexedModule): AnalyzedModule {
  const files = readFiles(entry.roots)
  const features = new Set<string>()
  const tokens = new Set<string>()
  const api = new Set<string>()
  const pages = new Set<string>()
  let contributions: AnalyzedModule['contributions']
  for (const moduleRoot of entry.roots) {
    const facts = extractModuleFacts({ moduleId: entry.id, moduleRoot, sourcePackage: entry.packageName === '@app' ? null : entry.packageName })
    facts.aclFeatures.forEach((feature) => features.add(feature))
    facts.diTokens.forEach((token) => tokens.add(token))
    facts.apiRoutes.forEach((route) => api.add(asApiPath(route.path)))
    facts.backendPages.forEach((page) => pages.add(page.path))
    if (!contributions) contributions = facts.extensionSurfaces
    else if (facts.extensionSurfaces) {
      contributions = {
        hosts: [...contributions.hosts, ...facts.extensionSurfaces.hosts],
        contributions: [...contributions.contributions, ...facts.extensionSurfaces.contributions],
        unresolved: [...contributions.unresolved, ...facts.extensionSurfaces.unresolved],
      }
    }
  }
  for (const file of files) {
    const route = staticApiRoute(file, entry.id)
    if (route) api.add(route)
  }
  return { entry, files, features, tokens, api, pages, contributions }
}

function propertyText(name: ts.PropertyName): string | undefined {
  return ts.isIdentifier(name) ? name.text : literalValue(name)
}

function callName(expression: ts.Expression): string | undefined {
  return ts.isIdentifier(expression) ? expression.text : ts.isPropertyAccessExpression(expression) ? expression.name.text : undefined
}

function lineOf(file: ParsedFile, node: ts.Node): number {
  return file.source.getLineAndCharacterOfPosition(node.getStart(file.source)).line + 1
}

function isValueImport(node: ts.ImportDeclaration): boolean {
  if (!node.importClause) return true
  const { isTypeOnly, name, namedBindings } = node.importClause
  if (isTypeOnly) return false
  return !!name || !namedBindings || !ts.isNamedImports(namedBindings) || namedBindings.elements.some((item) => !item.isTypeOnly)
}

function optionalServerRoute(node: ts.Node, source: ts.SourceFile): string | undefined {
  const branch = node.parent
  if (!ts.isConditionalExpression(branch) || branch.whenTrue !== node || branch.whenFalse.kind !== ts.SyntaxKind.NullKeyword
    || !ts.isJsxExpression(branch.parent) || !ts.isJsxAttribute(branch.parent.parent)) return undefined
  const guard = branch.condition
  if (!ts.isCallExpression(guard) || !ts.isIdentifier(guard.expression) || guard.expression.text !== 'isModuleEnabled') return undefined
  if (source.statements.some((statement) => ts.isExpressionStatement(statement) && literalValue(statement.expression) === 'use client')) return undefined
  const imported = source.statements.some((statement) => {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly
      || literalValue(statement.moduleSpecifier) !== '@open-mercato/shared/security/enabledModulesRegistry') return false
    const bindings = statement.importClause?.namedBindings
    return bindings && ts.isNamedImports(bindings) && bindings.elements.some((item) => !item.isTypeOnly && !item.propertyName && item.name.text === 'isModuleEnabled')
  })
  return imported ? literalValue(guard.arguments[0]) : undefined
}

type SourceReference = Reference & { optionalRouteOwner?: string }

function parseFileReferences(file: ParsedFile): SourceReference[] {
  const results: SourceReference[] = []
  const featureProperties = new Set(['requireFeatures', 'requireAnyFeatures', 'requireCustomerFeatures', 'features', 'requiredFeatures'])
  function add(kind: ReferenceKind, node: ts.Node | undefined, value: string | undefined, partial = false): void {
    if (!node || !value) return
    const reference: SourceReference = { kind, value, file: file.absolute, line: lineOf(file, node), partial }
    if (kind === 'api-path' && !partial) reference.optionalRouteOwner = optionalServerRoute(node, file.source)
    results.push(reference)
  }
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && isValueImport(node)) {
      add('import', node.moduleSpecifier, literalValue(node.moduleSpecifier))
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly
      && !(node.exportClause && ts.isNamedExports(node.exportClause) && node.exportClause.elements.every((item) => item.isTypeOnly))) {
      add('import', node.moduleSpecifier, literalValue(node.moduleSpecifier))
    } else if (ts.isCallExpression(node)) {
      const name = callName(node.expression)
      const arg = node.arguments[0]
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword || name === 'require') {
        add('import', arg, literalValue(arg))
      } else if (name === 'resolve' || name === 'hasRegistration') {
        add('di-token', arg, literalValue(arg))
      } else if (name === 'hasFeature') {
        const feature = node.arguments[1]
        add('feature', feature, literalValue(feature))
      }
    } else if (ts.isPropertyAssignment(node) && featureProperties.has(propertyText(node.name) ?? '')
      && ts.isArrayLiteralExpression(node.initializer)) {
      for (const value of node.initializer.elements) add('feature', value, literalValue(value))
    } else if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const value = ts.isTemplateExpression(node) ? node.head.text : node.text
      const kind = value.startsWith('/api/') ? 'api-path' : value.startsWith('/backend/') ? 'page-path' : undefined
      if (kind) add(kind, node, value, ts.isTemplateExpression(node))
    }
    ts.forEachChild(node, visit)
  }
  visit(file.source)
  return results
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function routeOwner(route: string, owner: string): RouteOwner {
  const segments = route.split('/').filter(Boolean)
  const dynamic = (segment: string): boolean => segment.startsWith('[') || segment.startsWith(':') || segment.startsWith('{')
  const pattern = segments.map((segment) => segment.includes('...') || segment.startsWith('[[...') ? '.+' : dynamic(segment) ? '[^/]+' : escapeRegExp(segment))
  return { route, owner, exact: !segments.some(dynamic), pattern: new RegExp(`^/${pattern.join('/')}/?$`) }
}

function routeModule(reference: Reference, routes: RouteOwner[]): string | undefined {
  const requestPath = reference.value.split(/[?#]/)[0]
  if (!reference.partial) {
    return routes.find((route) => route.exact && route.route === requestPath)?.owner
      ?? routes.find((route) => route.pattern.test(requestPath))?.owner
  }
  const prefix = requestPath.endsWith('/') ? requestPath : `${requestPath}/`
  const owners = new Set(routes.filter((route) => route.route.startsWith(prefix)).map((route) => route.owner))
  return owners.size === 1 ? [...owners][0] : undefined
}

function importModule(reference: Reference, roots: Map<string, string>, sourcePackage: string): string | undefined {
  if (reference.value.startsWith('@open-mercato/shared/modules/')) return undefined
  const direct = reference.value.match(/^(?:@[^/]+\/[^/]+\/modules|@\/modules)\/([a-z0-9_]+)(?:\/|$)/)
  if (direct) return direct[1]
  const samePackage = reference.value.startsWith(`${sourcePackage}/modules/`)
    ? reference.value.slice(sourcePackage.length + '/modules/'.length).split('/')[0]
    : undefined
  if (samePackage) return samePackage
  if (!reference.value.startsWith('.')) return undefined
  let current = path.resolve(path.dirname(reference.file), reference.value)
  while (current !== path.dirname(current)) {
    const owner = roots.get(current)
    if (owner) return owner
    current = path.dirname(current)
  }
  return undefined
}

function closure(entry: IndexedModule, modules: IndexedModule[], includeOptional: boolean): Set<string> {
  const reached = new Set<string>()
  const visited = new Set([entry.id])
  const pending = [entry]
  while (pending.length > 0) {
    const source = pending.pop()
    if (!source) continue
    const requirements = includeOptional ? [...source.requires, ...source.optionalRequires] : source.requires
    for (const requirement of requirements) {
      const target = resolveIndexedModule(requirement, modules)
      reached.add(target?.id ?? requirement)
      if (!target || visited.has(target.id)) continue
      visited.add(target.id)
      pending.push(target)
    }
  }
  return reached
}

function guardEvidence(file: ParsedFile, target: string, features: Set<string>, tokens: Set<string>, reference: Reference): boolean {
  const client = file.source.statements.some((statement) =>
    ts.isExpressionStatement(statement) && literalValue(statement.expression) === 'use client')
  let evidence = false
  function visit(node: ts.Node): void {
    if (evidence) return
    if (ts.isCallExpression(node)) {
      const name = callName(node.expression)
      const argument = literalValue(node.arguments[0])
      const moduleGuard = name === 'isClientModuleEnabled'
        || (client ? name === 'useModuleEnabled' : name === 'isModuleEnabled')
      if (moduleGuard && argument === target) evidence = true
      if (name === 'hasRegistration' && argument && tokens.has(argument)) evidence = true
      const feature = literalValue(node.arguments[1])
      if (name === 'hasFeature' && feature && features.has(feature)) evidence = true
      if (name === 'resolve' && reference.kind === 'di-token' && argument === reference.value) {
        const options = node.arguments[1]
        if (options && ts.isObjectLiteralExpression(options) && options.properties.some((property) =>
          ts.isPropertyAssignment(property) && propertyText(property.name) === 'allowUnregistered'
          && property.initializer.kind === ts.SyntaxKind.TrueKeyword)) evidence = true
        for (let parent: ts.Node | undefined = node; parent; parent = parent.parent) {
          if (ts.isTryStatement(parent) && parent.catchClause && node.getStart(file.source) < parent.tryBlock.end) evidence = true
        }
      }
    }
    if (ts.isPropertyAssignment(node) && ts.isArrayLiteralExpression(node.initializer)) {
      const key = propertyText(node.name)
      for (const entry of node.initializer.elements) {
        const value = literalValue(entry)
        if (key === 'requiredModules' && value === target) evidence = true
        if ((key === 'requiredFeatures' || key === 'requireFeatures' || key === 'requireAnyFeatures' || key === 'features') && value && features.has(value)) evidence = true
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file.source)
  return evidence
}

export function optionalCapabilityLabel(entry: IndexedModule, target: string): string | undefined {
  const key = `optionalRequires.${target}`
  for (const root of entry.roots) {
    const english = path.join(root, 'i18n', 'en.json')
    try {
      const text: Record<string, unknown> = JSON.parse(fs.readFileSync(english, 'utf8'))
      const value = text[`${entry.id}.${key}`] ?? text[key]
      if (typeof value === 'string' && value.trim()) return value
    } catch {
      // Missing capability labels are reported as declaration findings.
    }
  }
  return undefined
}

function readWidgetModuleRequirements(files: ParsedFile[]): Map<string, string[]> {
  const requirements = new Map<string, string[]>()
  for (const file of files) {
    if (!file.relative.startsWith('widgets/injection/')) continue
    function visit(node: ts.Node): void {
      if (ts.isPropertyAssignment(node) && propertyText(node.name) === 'metadata' && ts.isObjectLiteralExpression(node.initializer)) {
        const metadata = node.initializer.properties.filter(ts.isPropertyAssignment)
        const id = literalValue(metadata.find((entry) => propertyText(entry.name) === 'id')?.initializer)
        const dependencies = metadata.find((entry) => propertyText(entry.name) === 'requiredModules')?.initializer
        if (id && dependencies && ts.isArrayLiteralExpression(dependencies)) {
          requirements.set(id, dependencies.elements.map(literalValue).filter((value): value is string => !!value))
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(file.source)
  }
  return requirements
}

function hostContributions(modules: AnalyzedModule[], enabledIds: Set<string>): MissingContribution[] {
  const result: MissingContribution[] = []
  const candidates = modules.filter((module) => enabledIds.has(module.entry.id)).map((module) => ({
    contributions: module.contributions?.contributions ?? [],
    requirements: readWidgetModuleRequirements(module.files),
  }))
  for (const module of modules) {
    if (!enabledIds.has(module.entry.id)) continue
    const declaration = module.files.find((file) => /^extension-points\.[cm]?[jt]sx?$/.test(file.relative))
    if (!declaration) continue
    const file = declaration
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && callName(node.expression) === 'injectionExtensionHost'
        && node.arguments[0] && ts.isObjectLiteralExpression(node.arguments[0])) {
        const host = node.arguments[0]
        const spot = host.properties.find((item): item is ts.PropertyAssignment => ts.isPropertyAssignment(item) && propertyText(item.name) === 'spotId')
        const min = host.properties.find((item): item is ts.PropertyAssignment => ts.isPropertyAssignment(item) && propertyText(item.name) === 'minContributions')
        const spotId = spot ? literalValue(spot.initializer) : undefined
        if (spotId && min && ts.isNumericLiteral(min.initializer)) {
          const minimum = Number(min.initializer.text)
          const suffix = `@${spotId}`
          const count = candidates.reduce((total, { contributions, requirements }) => total + contributions.filter((contribution) => {
            if (!('targets' in contribution) || !contribution.id.endsWith(suffix)) return false
            const widgetId = contribution.id.slice(0, -suffix.length)
            return requirements.get(widgetId)?.every((id) => enabledIds.has(id)) ?? true
          }).length, 0)
          if (count < minimum) result.push({ module: module.entry.id, spotId, minimum, count, file: file.absolute, line: lineOf(file, node) })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(declaration.source)
  }
  return result
}

export function findMissingModuleContributions(entries: IndexedModule[]): MissingContribution[] {
  const enabled = entries.filter((entry) => entry.enabled)
  return hostContributions(enabled.map(analyzeModule), new Set(enabled.map((entry) => entry.id)))
}

export function analyzeModuleCoupling(
  entries: IndexedModule[],
  analyzedModuleIds: ReadonlySet<string> = new Set(entries.filter((entry) => entry.enabled).map((entry) => entry.id)),
): CouplingReport {
  const modules = new Map<string, AnalyzedModule>()
  const roots = new Map<string, string>()
  const api: RouteOwner[] = []
  const pages: RouteOwner[] = []
  const features = new Map<string, string>()
  const tokens = new Map<string, string>()
  const hostOwners = new Map<string, string>()
  for (const entry of [...entries.filter((item) => item.enabled), ...entries.filter((item) => !item.enabled)]) {
    if (modules.has(entry.id)) continue
    const analyzed = analyzeModule(entry)
    modules.set(entry.id, analyzed)
    entry.roots.forEach((root) => roots.set(root, entry.id))
    analyzed.api.forEach((route) => api.push(routeOwner(route, entry.id)))
    analyzed.pages.forEach((route) => pages.push(routeOwner(route, entry.id)))
    analyzed.contributions?.hosts.forEach((host) => hostOwners.set(host.id, host.ownerModule))
    analyzed.features.forEach((feature) => { if (!features.has(feature)) features.set(feature, entry.id) })
    analyzed.tokens.forEach((token) => { if (!tokens.has(token)) tokens.set(token, entry.id) })
  }
  const hard = new Map([...modules.values()].map(({ entry }) => [entry.id, closure(entry, entries, false)]))
  const dependencies = new Map([...modules.values()].map(({ entry }) => [entry.id, closure(entry, entries, true)]))
  const findings: CouplingFinding[] = []
  const dangling: DanglingReference[] = []
  for (const [module, analyzed] of modules) {
    if (!analyzedModuleIds.has(module)) continue
    const knownHard = hard.get(module)
    const optional = new Set(analyzed.entry.optionalRequires.map((requirement) => resolveModuleRequirement(requirement, entries) ?? requirement))
    for (const target of optional) {
      const index = analyzed.files.find((file) => /^index\.[cm]?[jt]sx?$/.test(file.relative))
      if (index && !optionalCapabilityLabel(analyzed.entry, target)) {
        findings.push({ rule: 'R1', module, target, file: index.absolute, message: `Missing English capability label for optional module '${target}'` })
      }
    }
    for (const file of analyzed.files) {
      const integration = file.relative.split('/').includes('__integration__')
      if (integration && !file.relative.endsWith('.spec.ts')) continue
      const moduleRoot = integration
        ? analyzed.entry.roots.find((root) => path.join(root, file.relative) === file.absolute)
        : undefined
      const testDependencies = moduleRoot
        ? new Set(resolveModuleDependenciesForSpec(moduleRoot, file.relative, { includeOptional: true }))
        : undefined
      const fileContributions = analyzed.contributions?.contributions.filter((item) =>
        'source' in item && item.source.path.endsWith(`/${file.relative}`)) ?? []
      const structural = new Set(fileContributions.flatMap((item) =>
        'targets' in item
          ? item.targets.map((target) => hostOwners.get(target.id)).filter((owner): owner is string => !!owner)
          : []))
      const providesDashboardWidget = fileContributions.some((item) =>
        item.kind === 'widget' && item.details.payload === 'dashboard')
      const providesInboxActions = /^inbox-actions\.[cm]?[jt]s$/.test(file.relative)
        && file.source.statements.some((statement) => ts.isExportAssignment(statement))
      for (const reference of parseFileReferences(file)) {
        if (integration && reference.kind === 'import'
          && reference.value.startsWith('@open-mercato/core/modules/core/__integration__/')) continue
        const target = reference.kind === 'import' ? importModule(reference, roots, analyzed.entry.packageName)
          : reference.kind === 'api-path' ? routeModule(reference, api)
            : reference.kind === 'page-path' ? routeModule(reference, pages)
              : reference.kind === 'feature' ? features.get(reference.value) : tokens.get(reference.value)
        if (providesDashboardWidget && target === 'dashboards'
          && reference.kind === 'feature' && reference.value === 'analytics.view') continue
        if (providesInboxActions && target === 'inbox_ops' && reference.kind === 'import') continue
        if (!target) {
          if (!integration && (reference.kind === 'api-path' || reference.kind === 'page-path') && !reference.partial) {
            dangling.push({ ...reference, module })
          }
          continue
        }
        if (target === module || structural.has(target)) continue
        const context = { module, target, file: file.absolute, line: reference.line, kind: reference.kind }
        if (integration) {
          if (!kernel.has(target) && !knownHard?.has(target) && !testDependencies?.has(target)) {
            findings.push({ ...context, rule: 'R4', message: `Integration spec must declare dependsOnModules: ['${target}']` })
          }
          continue
        }
        const gatedKernelRoute = kernel.has(module) && reference.optionalRouteOwner === target
        if (!kernel.has(target) && !knownHard?.has(target) && !optional.has(target) && !gatedKernelRoute) {
          findings.push({ ...context, rule: 'R1', message: `'${module}' references '${target}' without a dependency declaration` })
        }
        if (optional.has(target)) {
          const peer = modules.get(target)
          if (!guardEvidence(file, target, peer?.features ?? new Set(), peer?.tokens ?? new Set(), reference)) {
            findings.push({ ...context, rule: 'R2', message: `Optional reference to '${target}' has no module guard` })
          }
        }
        if (!(kernel.has(module) && kernel.has(target)) && dependencies.get(target)?.has(module)) {
          findings.push({ ...context, rule: 'R5', message: `'${module}' references its consumer '${target}'` })
        }
      }
    }
  }
  return { findings, dangling, contributions: hostContributions([...modules.values()], new Set(analyzedModuleIds)) }
}

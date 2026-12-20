import type { FormSectionOverridesMap, FormSectionOverride } from '@open-mercato/shared/modules/overrides'
import path from 'node:path'
import fs from 'node:fs'
import ts from 'typescript-js'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { resolveInstalledPackageRootWithRequire } from './module-package'
import { assertModuleNotGatedOff, ModuleGatedOffError } from './modules-config'
import { inferLegacyWmsIntegrations } from './legacy-wms-integrations'
import { redirectMovedCoreModules } from './moved-core-modules'

export { MOVED_CORE_MODULES } from './moved-core-modules'

/**
 * Resolved execution environment for the CLI.
 * Produced once by resolveEnvironment() and consumed by all subsystems.
 * Eliminates per-subsystem isMonorepo() branching and hardcoded path segments.
 */
export type CliEnvironment = {
  /** Whether the CLI is running inside a Yarn/npm workspace monorepo. */
  mode: 'monorepo' | 'standalone'
  /** Workspace or project root (where package.json / node_modules live). */
  rootDir: string
  /** Next.js application directory (contains src/, package.json, next.config.*). */
  appDir: string
  /**
   * Resolve the root directory of an installed @open-mercato package.
   * Monorepo: packages/<pkg>/   Standalone: node_modules/<pkg>/
   */
  packageRoot: (packageName: string) => string
}

export type ModuleEntry = {
  id: string
  from?: '@open-mercato/core' | '@app' | string
  locator?: string
  packageName?: string
  devSupervisorRequiresFullBootstrap?: boolean
  formSectionOverrides?: Readonly<FormSectionOverridesMap>
}

export type PackageInfo = {
  name: string
  version?: string | null
  path: string
  modulesPath: string
}

export interface PackageResolver {
  isMonorepo(): boolean
  getRootDir(): string
  getAppDir(): string
  getOutputDir(): string
  getModulesConfigPath(): string
  discoverPackages(): PackageInfo[]
  loadEnabledModules(): ModuleEntry[]
  getModulePaths(entry: ModuleEntry): { appBase: string; pkgBase: string }
  getModuleImportBase(entry: ModuleEntry): { appBase: string; pkgBase: string }
  getPackageOutputDir(packageName: string): string
  getPackageRoot(from?: string): string
  /** Whether `packageName` is a source workspace package that may receive generated output. */
  isWorkspacePackage?(packageName: string): boolean
  /** Whether Open Mercato packages are installed into a workspace rather than checked out as source. */
  isInstalledCoreWorkspace?(): boolean
}

function pkgDirFor(rootDir: string, from?: string, isMonorepo = true, appDir = rootDir): string {
  const packageRoot = pkgRootFor(rootDir, from, isMonorepo, appDir)
  const sourceModules = path.join(packageRoot, 'src', 'modules')
  const distModules = path.join(packageRoot, 'dist', 'modules')
  const workspacePackage = isMonorepo && packageRoot.startsWith(path.join(rootDir, 'packages') + path.sep)
  if (workspacePackage && fs.existsSync(sourceModules)) return sourceModules
  if (fs.existsSync(distModules)) return distModules
  return sourceModules
}

function pkgRootFor(rootDir: string, from?: string, isMonorepo = true, appDir = rootDir): string {
  const packageName = from || '@open-mercato/core'
  if (isMonorepo) {
    const workspaceMatch = packageName.match(/^@open-mercato\/(.+)$/)
    if (workspaceMatch) {
      const workspaceRoot = path.join(rootDir, 'packages', workspaceMatch[1])
      if (fs.existsSync(workspaceRoot)) return workspaceRoot
    }
  }
  return resolveInstalledPackageRootWithRequire(packageName, appDir) ?? path.join(rootDir, 'node_modules', packageName)
}

function staticFormSectionOverrides(expression: ts.Expression): FormSectionOverridesMap | undefined {
  const initializers = new Map<string, ts.Expression>()
  for (const statement of expression.getSourceFile().statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer) initializers.set(declaration.name.text, declaration.initializer)
    }
  }
  function unwrap(value: ts.Expression): ts.Expression {
    const visited = new Set<string>()
    while (true) {
      if (ts.isAsExpression(value) || ts.isSatisfiesExpression(value) || ts.isParenthesizedExpression(value)) {
        value = value.expression
        continue
      }
      if (!ts.isIdentifier(value) || visited.has(value.text)) return value
      const resolved = initializers.get(value.text)
      if (!resolved) return value
      visited.add(value.text)
      value = resolved
    }
  }
  function fields(value: ts.Expression | undefined, visited: ReadonlySet<ts.Expression> = new Set()): Map<string, ts.Expression> {
    if (!value) return new Map()
    const node = unwrap(value)
    if (!ts.isObjectLiteralExpression(node) || visited.has(node)) return new Map()
    const next = new Set([...visited, node])
    const output = new Map<string, ts.Expression>()
    for (const property of node.properties) {
      if (ts.isSpreadAssignment(property)) for (const [key, entry] of fields(property.expression, next)) output.set(key, entry)
      else if (ts.isShorthandPropertyAssignment(property)) output.set(property.name.text, property.name)
      else if (ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name))) {
        output.set(property.name.text, property.initializer)
      }
    }
    return output
  }
  const entries = fields(fields(fields(expression).get('forms')).get('sections'))
  const result = new Map<string, FormSectionOverride | null>()
  function text(input: ts.Expression | undefined): string | undefined {
    const node = input ? unwrap(input) : undefined
    return node && ts.isStringLiteralLike(node) ? node.text : undefined
  }
  for (const [key, value] of entries) {
    if (unwrap(value).kind === ts.SyntaxKind.NullKeyword) {
      result.set(key, null)
      continue
    }
    const options = fields(value)
    const operation = text(options.get('operation'))
    const contributionId = text(options.get('contributionId'))
    if (!contributionId || (operation !== 'add' && operation !== 'hide' && operation !== 'replace')) continue
    if (operation !== 'add') {
      result.set(key, { operation, contributionId })
      continue
    }
    const placement = fields(options.get('placement'))
    const rawPosition = placement.get('position')
    const positionNode = rawPosition ? unwrap(rawPosition) : undefined
    const position = positionNode && ts.isPropertyAccessExpression(positionNode)
      && ts.isIdentifier(positionNode.expression) && positionNode.expression.text === 'InjectionPosition'
      && ['First', 'Last', 'Before', 'After'].includes(positionNode.name.text)
      ? positionNode.name.text.toLowerCase() : text(rawPosition)
    const relativeTo = text(placement.get('relativeTo'))
    const allowed: ReadonlySet<string> = new Set(['first', 'last', 'before', 'after'])
    if (placement.size && (!position || !allowed.has(position))) continue
    result.set(key, { operation, contributionId, ...(position ? {
      placement: { position: position as NonNullable<Extract<FormSectionOverride, { operation: 'add' }>['placement']>['position'], relativeTo },
    } : {}) })
  }
  return result.size ? Object.fromEntries(result) : undefined
}

function parseModuleEntryFromObjectLiteral(node: ts.ObjectLiteralExpression): ModuleEntry | null {
  let id: string | null = null
  let from: string | null = null
  let locator: string | undefined
  let packageName: string | undefined
  let devSupervisorRequiresFullBootstrap = false
  let formSectionOverrides: FormSectionOverridesMap | undefined
  for (const property of node.properties) {
    if (ts.isShorthandPropertyAssignment(property) && property.name.text === 'overrides') {
      formSectionOverrides = staticFormSectionOverrides(property.name)
      continue
    }
    if (!ts.isPropertyAssignment(property)) continue
    const key = ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)
      ? property.name.text
      : null
    if (key === 'id' && ts.isStringLiteralLike(property.initializer)) {
      id = property.initializer.text
    }
    if (key === 'from' && ts.isStringLiteralLike(property.initializer)) {
      from = property.initializer.text
    }
    if (key === 'packageName' && ts.isStringLiteralLike(property.initializer)) {
      packageName = property.initializer.text
    }
    if (key === 'locator' && ts.isStringLiteralLike(property.initializer)) {
      locator = property.initializer.text
    }
    if (key === 'overrides') {
      formSectionOverrides = staticFormSectionOverrides(property.initializer)
      if (!ts.isObjectLiteralExpression(property.initializer)) {
        devSupervisorRequiresFullBootstrap = true
        continue
      }
      for (const overrideProperty of property.initializer.properties) {
        if (ts.isSpreadAssignment(overrideProperty)) {
          devSupervisorRequiresFullBootstrap = true
          break
        }
        if (!ts.isPropertyAssignment(overrideProperty)) continue
        const overrideKey = ts.isIdentifier(overrideProperty.name) || ts.isStringLiteralLike(overrideProperty.name)
          ? overrideProperty.name.text
          : null
        if (overrideKey === 'workers' || overrideKey === 'cli') {
          devSupervisorRequiresFullBootstrap = true
          break
        }
      }
    }
  }
  if (!id) return null
  return {
    id,
    from: from ?? '@open-mercato/core',
    ...(locator ? { locator } : {}),
    ...(packageName ? { packageName } : {}),
    ...(devSupervisorRequiresFullBootstrap ? { devSupervisorRequiresFullBootstrap: true } : {}),
    ...(formSectionOverrides ? { formSectionOverrides } : {}),
  }
}

function parseProcessEnvAccess(
  node: ts.Expression,
  env: NodeJS.ProcessEnv,
): { matched: boolean; value: string | undefined } {
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) {
    const target = node.expression
    if (
      ts.isPropertyAccessExpression(target)
      && ts.isIdentifier(target.expression)
      && target.expression.text === 'process'
      && target.name.text === 'env'
    ) {
      return { matched: true, value: env[node.name.text] }
    }
  }
  if (
    ts.isElementAccessExpression(node)
    && ts.isPropertyAccessExpression(node.expression)
    && ts.isIdentifier(node.expression.expression)
    && node.expression.expression.text === 'process'
    && node.expression.name.text === 'env'
    && ts.isStringLiteralLike(node.argumentExpression)
  ) {
    return { matched: true, value: env[node.argumentExpression.text] }
  }
  return { matched: false, value: undefined }
}

function evaluateStaticExpression(node: ts.Expression, env: NodeJS.ProcessEnv): unknown {
  return evaluateStaticExpressionWithScope(node, env, new Map())
}

function evaluateStaticExpressionWithScope(
  node: ts.Expression,
  env: NodeJS.ProcessEnv,
  scope: Map<string, unknown>,
): unknown {
  if (ts.isParenthesizedExpression(node)) return evaluateStaticExpressionWithScope(node.expression, env, scope)
  if (ts.isIdentifier(node)) {
    return scope.get(node.text)
  }
  if (ts.isStringLiteralLike(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isNumericLiteral(node)) return Number(node.text)
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false
  if (node.kind === ts.SyntaxKind.NullKeyword) return null

  const envAccess = parseProcessEnvAccess(node, env)
  if (envAccess.matched) return envAccess.value

  if (ts.isPropertyAccessExpression(node)) {
    const target = evaluateStaticExpressionWithScope(node.expression, env, scope)
    if (target && typeof target === 'object' && node.name.text in target) {
      return (target as Record<string, unknown>)[node.name.text]
    }
    return undefined
  }

  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    return !Boolean(evaluateStaticExpressionWithScope(node.operand, env, scope))
  }

  if (ts.isBinaryExpression(node)) {
    if (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      return Boolean(evaluateStaticExpressionWithScope(node.left, env, scope))
        && Boolean(evaluateStaticExpressionWithScope(node.right, env, scope))
    }
    if (node.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
      return Boolean(evaluateStaticExpressionWithScope(node.left, env, scope))
        || Boolean(evaluateStaticExpressionWithScope(node.right, env, scope))
    }
    if (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) {
      return evaluateStaticExpressionWithScope(node.left, env, scope) === evaluateStaticExpressionWithScope(node.right, env, scope)
    }
    if (node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken) {
      return evaluateStaticExpressionWithScope(node.left, env, scope) !== evaluateStaticExpressionWithScope(node.right, env, scope)
    }
  }

  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'parseBooleanWithDefault') {
    const rawValueNode = node.arguments[0]
    const fallbackNode = node.arguments[1]
    const rawValue = rawValueNode ? evaluateStaticExpressionWithScope(rawValueNode, env, scope) : undefined
    const fallbackValue = fallbackNode ? evaluateStaticExpressionWithScope(fallbackNode, env, scope) : false
    return parseBooleanWithDefault(typeof rawValue === 'string' ? rawValue : undefined, Boolean(fallbackValue))
  }

  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'some') {
    const target = evaluateStaticExpressionWithScope(node.expression.expression, env, scope)
    const predicate = node.arguments[0]
    if (!Array.isArray(target) || !predicate) return undefined

    return target.some((entry) => {
      if (!ts.isArrowFunction(predicate) && !ts.isFunctionExpression(predicate)) return false

      const localScope = new Map(scope)
      const parameter = predicate.parameters[0]
      if (parameter && ts.isIdentifier(parameter.name)) {
        localScope.set(parameter.name.text, entry)
      }

      if (ts.isBlock(predicate.body)) {
        const returnStatement = predicate.body.statements.find((statement): statement is ts.ReturnStatement =>
          ts.isReturnStatement(statement),
        )
        if (!returnStatement?.expression) return false
        return Boolean(evaluateStaticExpressionWithScope(returnStatement.expression, env, localScope))
      }

      return Boolean(evaluateStaticExpressionWithScope(predicate.body, env, localScope))
    })
  }

  return undefined
}

function evaluateStaticCondition(
  node: ts.Expression,
  env: NodeJS.ProcessEnv,
  scope: Map<string, unknown>,
): boolean {
  const evaluated = evaluateStaticExpressionWithScope(node, env, scope)
  return Boolean(evaluated)
}

function collectPushEntriesFromStatement(
  statement: ts.Statement,
  env: NodeJS.ProcessEnv,
  targetVariableName: string,
  scope: Map<string, unknown>,
): ModuleEntry[] {
  if (ts.isBlock(statement)) {
    return statement.statements.flatMap((child) => collectPushEntriesFromStatement(child, env, targetVariableName, scope))
  }

  if (ts.isIfStatement(statement)) {
    if (evaluateStaticCondition(statement.expression, env, scope)) {
      return collectPushEntriesFromStatement(statement.thenStatement, env, targetVariableName, scope)
    }
    if (statement.elseStatement) {
      return collectPushEntriesFromStatement(statement.elseStatement, env, targetVariableName, scope)
    }
    return []
  }

  if (!ts.isExpressionStatement(statement)) return []
  const expression = statement.expression
  if (!ts.isCallExpression(expression)) return []
  if (!ts.isPropertyAccessExpression(expression.expression)) return []
  const pushTarget = expression.expression.expression
  const pushMethod = expression.expression.name
  if (!ts.isIdentifier(pushTarget) || pushTarget.text !== targetVariableName) return []
  if (pushMethod.text !== 'push') return []

  return expression.arguments.flatMap((argument) => {
    if (!ts.isObjectLiteralExpression(argument)) return []
    const entry = parseModuleEntryFromObjectLiteral(argument)
    return entry ? [entry] : []
  })
}

function validateFormSectionGates(sourceFile: ts.SourceFile, targetVariableName: string): void {
  const initializers = new Map<string, ts.Expression>()
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      const initializer = declaration.initializer
      if (!initializer) continue
      function mapBinding(binding: ts.BindingName, value: ts.Expression): void {
        if (ts.isIdentifier(binding)) initializers.set(binding.text, value)
        else for (const element of binding.elements) if (ts.isBindingElement(element)) mapBinding(element.name, value)
      }
      mapBinding(declaration.name, initializer)
    }
  }

  function serverEnvironmentReads(expression: ts.Expression): string[] {
    const found = new Set<string>()
    const seen = new Set<string>()
    function visit(node: ts.Node): void {
      if (ts.isIdentifier(node) && !seen.has(node.text)) {
        seen.add(node.text)
        const initializer = initializers.get(node.text)
        if (initializer && node.text !== targetVariableName) visit(initializer)
      }
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)
          && node.expression.text === 'process' && node.name.text === 'env') {
        found.add('<dynamic process.env>')
        return
      }
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        const target = node.expression
        if (ts.isPropertyAccessExpression(target) && target.name.text === 'env'
            && ts.isIdentifier(target.expression) && target.expression.text === 'process') {
          const environmentKey = ts.isPropertyAccessExpression(node) ? node.name.text
            : ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : '<dynamic process.env>'
          if (!environmentKey.startsWith('NEXT_PUBLIC_')) found.add(environmentKey)
          return
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(expression)
    return [...found].sort((left, right) => left < right ? -1 : left > right ? 1 : 0)
  }

  function assertGates(gates: readonly ts.Expression[]): void {
    const serverKeys = [...new Set(gates.flatMap(serverEnvironmentReads))].sort((left, right) => left < right ? -1 : left > right ? 1 : 0)
    if (serverKeys.length) {
      throw new Error(`[resolver] forms.sections in src/modules.ts requires browser-visible module gating; server-only: ${serverKeys.join(', ')}`)
    }
  }

  function inspectOverride(
    node: ts.Expression,
    keys: readonly string[],
    gates: readonly ts.Expression[],
    seen: ReadonlySet<string> = new Set(),
  ): void {
    if (ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node) || ts.isAsExpression(node)) {
      inspectOverride(node.expression, keys, gates, seen)
    } else if (ts.isConditionalExpression(node)) {
      inspectOverride(node.whenTrue, keys, [...gates, node.condition], seen)
      inspectOverride(node.whenFalse, keys, [...gates, node.condition], seen)
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      inspectOverride(node.right, keys, [...gates, node.left], seen)
    } else if (ts.isIdentifier(node) && !seen.has(node.text) && initializers.has(node.text)) {
      const initializer = initializers.get(node.text)
      if (initializer) inspectOverride(initializer, keys, gates, new Set([...seen, node.text]))
    } else if (!keys.length) {
      assertGates([...gates, node])
    } else if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        if (ts.isSpreadAssignment(property)) inspectOverride(property.expression, keys, gates, seen)
        if (ts.isShorthandPropertyAssignment(property) && property.name.text === keys[0]) {
          inspectOverride(property.name, keys.slice(1), gates, seen)
        }
        if (ts.isPropertyAssignment(property)
            && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name))
            && property.name.text === keys[0]) {
          inspectOverride(property.initializer, keys.slice(1), gates, seen)
        }
      }
    }
  }

  function inspectModules(node: ts.Node, gates: readonly ts.Expression[], seen: ReadonlySet<string> = new Set()): void {
    if (ts.isIdentifier(node) && !seen.has(node.text)) {
      const initializer = initializers.get(node.text)
      if (initializer && node.text !== targetVariableName) inspectModules(initializer, gates, new Set([...seen, node.text]))
    } else if (ts.isObjectLiteralExpression(node)) {
      inspectOverride(node, ['overrides', 'forms', 'sections'], gates)
    } else if (ts.isConditionalExpression(node)) {
      inspectModules(node.whenTrue, [...gates, node.condition], seen)
      inspectModules(node.whenFalse, [...gates, node.condition], seen)
    } else {
      ts.forEachChild(node, (child) => inspectModules(child, gates, seen))
    }
  }

  function inspectStatement(statement: ts.Statement, gates: readonly ts.Expression[]): void {
    if (ts.isBlock(statement)) {
      for (const child of statement.statements) inspectStatement(child, gates)
      return
    }
    if (ts.isIfStatement(statement)) {
      const branchGates = [...gates, statement.expression]
      inspectStatement(statement.thenStatement, branchGates)
      if (statement.elseStatement) inspectStatement(statement.elseStatement, branchGates)
      return
    }
    if (ts.isExpressionStatement(statement)) inspectPush(statement.expression, gates)
  }

  function inspectPush(node: ts.Expression, gates: readonly ts.Expression[]): void {
    if (ts.isParenthesizedExpression(node)) inspectPush(node.expression, gates)
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      inspectPush(node.right, [...gates, node.left])
    }
    if (ts.isConditionalExpression(node)) {
      inspectPush(node.whenTrue, [...gates, node.condition])
      inspectPush(node.whenFalse, [...gates, node.condition])
    }
    if (!ts.isCallExpression(node)) return
    const { expression, arguments: entries } = node
    if (ts.isPropertyAccessExpression(expression) && expression.name.text === 'push'
        && ts.isIdentifier(expression.expression) && expression.expression.text === targetVariableName) {
      for (const entry of entries) inspectModules(entry, gates)
    }
  }

  const enabled = initializers.get(targetVariableName)
  if (enabled) inspectModules(enabled, [])
  for (const statement of sourceFile.statements) inspectStatement(statement, [])
}

function parseModulesFromSource(source: string, env: NodeJS.ProcessEnv = process.env): ModuleEntry[] {
  const sourceFile = ts.createSourceFile('modules.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const modules: ModuleEntry[] = []
  const variableName = 'enabledModules'
  validateFormSectionGates(sourceFile, variableName)
  const scope = new Map<string, unknown>()
  let foundDeclaration = false

  for (const statement of sourceFile.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) continue
        if (declaration.name.text === variableName) {
          if (!declaration.initializer || !ts.isArrayLiteralExpression(declaration.initializer)) continue
          const fromArray = declaration.initializer.elements.flatMap((element) => {
            if (!ts.isObjectLiteralExpression(element)) return []
            const entry = parseModuleEntryFromObjectLiteral(element)
            return entry ? [entry] : []
          })
          modules.push(...fromArray)
          scope.set(variableName, [...modules])
          foundDeclaration = true
          continue
        }
        if (!declaration.initializer) continue
        scope.set(
          declaration.name.text,
          evaluateStaticExpressionWithScope(declaration.initializer, env, scope),
        )
      }
      continue
    }
    if (!foundDeclaration) continue
    const pushedEntries = collectPushEntriesFromStatement(statement, env, variableName, scope)
    if (pushedEntries.length > 0) {
      modules.push(...pushedEntries)
      scope.set(variableName, [...modules])
    }
  }

  return dedupeModulesById(modules)
}

const reportedDuplicateModuleIds = new Set<string>()

function dedupeModulesById(modules: ModuleEntry[]): ModuleEntry[] {
  const seen = new Map<string, ModuleEntry>()
  for (const entry of modules) {
    const existing = seen.get(entry.id)
    if (!existing) {
      seen.set(entry.id, entry)
      continue
    }
    if (entry.devSupervisorRequiresFullBootstrap && !existing.devSupervisorRequiresFullBootstrap) {
      seen.set(entry.id, { ...existing, devSupervisorRequiresFullBootstrap: true })
    }
    if (reportedDuplicateModuleIds.has(entry.id)) continue
    reportedDuplicateModuleIds.add(entry.id)
    console.warn(
      `[resolver] Module "${entry.id}" is registered more than once in src/modules.ts (from "${existing.from ?? '@open-mercato/core'}" and "${entry.from ?? '@open-mercato/core'}"). Keeping the first registration; remove the duplicate entry.`,
    )
  }
  return Array.from(seen.values())
}

export function readEnabledModulesFromConfig(cfgPath: string): ModuleEntry[] {
  const source = fs.readFileSync(cfgPath, 'utf8')
  return parseModulesFromSource(source)
}

function loadEnabledModulesFromConfig(appDir: string): ModuleEntry[] {
  const cfgPath = path.resolve(appDir, 'src/modules.ts')
  if (fs.existsSync(cfgPath)) {
    try {
      return readEnabledModulesFromConfig(cfgPath)
    } catch (error) {
      console.warn(
        '[resolver] Failed to read enabled modules from src/modules.ts, falling back to src/modules scan:',
        error,
      )
    }
  }
  // Fallback: scan src/modules/* to keep backward compatibility
  const modulesRoot = path.resolve(appDir, 'src/modules')
  if (!fs.existsSync(modulesRoot)) return []
  const scannedModules = fs
    .readdirSync(modulesRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => ({ id: e.name, from: '@app' as const }))

  return scannedModules
}

const reportedLegacyWmsIntegrations = new Set<string>()

function resolveLegacyWmsIntegrations(
  enabled: ModuleEntry[],
  appDir: string,
  coreModulesDir: string,
): ModuleEntry[] {
  const configPath = path.join(appDir, 'src', 'modules.ts')
  const integrationEntries = inferLegacyWmsIntegrations(
    enabled,
    (id) => {
      try {
        assertModuleNotGatedOff(configPath, id)
        return false
      } catch (error) {
        if (error instanceof ModuleGatedOffError) return true
        throw error
      }
    },
    (id) => ['index.ts', 'index.js'].some((file) => fs.existsSync(path.join(coreModulesDir, id, file))),
  )
  for (const { id, from } of integrationEntries) {
    const warningKey = `${configPath}:${id}`
    if (!reportedLegacyWmsIntegrations.has(warningKey)) {
      reportedLegacyWmsIntegrations.add(warningKey)
      console.warn(`[resolver] Enabled ${id} for a legacy WMS configuration. Add { id: '${id}', from: '${from}' } to src/modules.ts before the compatibility bridge is retired.`)
    }
  }

  return integrationEntries
}

function discoverPackagesInMonorepo(rootDir: string): PackageInfo[] {
  const packagesDir = path.join(rootDir, 'packages')
  if (!fs.existsSync(packagesDir)) return []

  const packages: PackageInfo[] = []
  const entries = fs.readdirSync(packagesDir, { withFileTypes: true })

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const pkgPath = path.join(packagesDir, entry.name)
    const pkgJsonPath = path.join(pkgPath, 'package.json')

    if (!fs.existsSync(pkgJsonPath)) continue

    try {
      const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'))
      // Read from src/modules (TypeScript source)
      const modulesPath = path.join(pkgPath, 'src', 'modules')

      if (fs.existsSync(modulesPath)) {
        packages.push({
          name: pkgJson.name || `@open-mercato/${entry.name}`,
          version: typeof pkgJson.version === 'string' ? pkgJson.version : null,
          path: pkgPath,
          modulesPath,
        })
      }
    } catch {
      // Skip invalid packages
    }
  }

  return packages
}

function discoverPackagesInNodeModules(rootDir: string, appDir: string = rootDir): PackageInfo[] {
  const packageNames = new Set<string>()
  const scopeDirectories = new Set([
    path.join(rootDir, 'node_modules', '@open-mercato'),
    path.join(appDir, 'node_modules', '@open-mercato'),
  ])
  for (const nodeModulesPath of scopeDirectories) {
    if (!fs.existsSync(nodeModulesPath)) continue
    try {
      for (const entry of fs.readdirSync(nodeModulesPath, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) continue
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
        packageNames.add(entry.name)
      }
    } catch {
      // Skip unreadable node_modules scopes
    }
  }

  const packages: PackageInfo[] = []
  for (const scopeName of packageNames) {
    const packageName = `@open-mercato/${scopeName}`
    const pkgPath = resolveInstalledPackageRootWithRequire(packageName, appDir)
      ?? path.join(rootDir, 'node_modules', packageName)
    const pkgJsonPath = path.join(pkgPath, 'package.json')

    if (!fs.existsSync(pkgJsonPath)) continue

    try {
      const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'))
      const distModulesPath = path.join(pkgPath, 'dist', 'modules')
      const srcModulesPath = path.join(pkgPath, 'src', 'modules')
      const modulesPath = fs.existsSync(distModulesPath) ? distModulesPath : srcModulesPath

      if (fs.existsSync(modulesPath)) {
        packages.push({
          name: pkgJson.name || packageName,
          version: typeof pkgJson.version === 'string' ? pkgJson.version : null,
          path: pkgPath,
          modulesPath,
        })
      }
    } catch {
      // Skip invalid packages
    }
  }

  return packages
}

function sameRealPath(left: string, right: string): boolean {
  try {
    return fs.realpathSync(left) === fs.realpathSync(right)
  } catch {
    return false
  }
}

function hasAppDirectoryMarkers(appDir: string): boolean {
  try {
    if (!fs.statSync(path.join(appDir, 'package.json')).isFile()) return false
    if (!fs.statSync(path.join(appDir, 'src')).isDirectory()) return false
  } catch {
    return false
  }
  return true
}

function isInvokingWorkspaceAppDirectory(cwd: string, rootDir: string): boolean {
  const resolvedCwd = path.resolve(cwd)
  const invokingParent = path.dirname(resolvedCwd)
  const appsDir = path.join(path.resolve(rootDir), 'apps')
  if (invokingParent !== appsDir && !sameRealPath(invokingParent, appsDir)) return false
  if (!hasAppDirectoryMarkers(resolvedCwd)) return false
  return true
}

function detectAppDir(rootDir: string, isMonorepo: boolean): string {
  if (!isMonorepo) {
    // Production mode: app is at root
    return rootDir
  }

  // Monorepo mode: look for app in apps/mercato/ or apps/app/
  const mercatoApp = path.join(rootDir, 'apps', 'mercato')
  if (fs.existsSync(mercatoApp)) {
    return mercatoApp
  }

  const defaultApp = path.join(rootDir, 'apps', 'app')
  if (fs.existsSync(defaultApp)) {
    return defaultApp
  }

  // Fallback: check if apps directory exists and has any app
  const appsDir = path.join(rootDir, 'apps')
  if (fs.existsSync(appsDir)) {
    const entries = fs.readdirSync(appsDir, { withFileTypes: true })
    const appEntry = entries.find(
      (e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'docs'
    )
    if (appEntry) {
      return path.join(appsDir, appEntry.name)
    }
  }

  // Final fallback for legacy structure: root is the app
  return rootDir
}

function findNodeModulesRoots(startDir: string): string[] {
  // Walk up to find directories with node_modules/@open-mercato/core
  const roots: string[] = []
  let dir = startDir
  while (dir !== path.dirname(dir)) {
    const corePkgPath = path.join(dir, 'node_modules', '@open-mercato', 'core')
    if (fs.existsSync(corePkgPath)) roots.push(dir)
    dir = path.dirname(dir)
  }
  return roots
}

function readWorkspacePatterns(rootDir: string): string[] {
  const manifestPath = path.join(rootDir, 'package.json')
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    if (!manifest || typeof manifest !== 'object') return []
    const workspaces = (manifest as { workspaces?: unknown }).workspaces
    const patterns = Array.isArray(workspaces)
      ? workspaces
      : workspaces && typeof workspaces === 'object' && Array.isArray((workspaces as { packages?: unknown }).packages)
        ? (workspaces as { packages: unknown[] }).packages
        : []
    return patterns.filter((pattern): pattern is string => typeof pattern === 'string')
  } catch {
    return []
  }
}

type WorkspacePattern = {
  negated: boolean
  segments: string[]
}

/**
 * Parses a workspace directory pattern. Supports exact paths, single-segment
 * globs (`*` and `?`), an exact `**` segment for zero-or-more directory levels,
 * and leading `!` for exclusion. Recursing through `**` skips dot directories,
 * `node_modules`, and symlinks. Returns null for unsupported or unsafe patterns
 * (absolute/drive-prefixed paths, `.`/`..`, empty segments).
 */
function parseWorkspacePattern(rawPattern: string): WorkspacePattern | null {
  let pattern = rawPattern.trim()
  if (!pattern) return null
  const negated = pattern.startsWith('!')
  if (negated) pattern = pattern.slice(1).trim()
  if (!pattern) return null
  if (path.isAbsolute(pattern) || /^[A-Za-z]:/.test(pattern)) return null

  pattern = pattern.replace(/\\/g, '/')
  if (pattern.startsWith('/')) return null
  if (pattern.startsWith('./')) pattern = pattern.slice(2)
  if (pattern.endsWith('/')) pattern = pattern.slice(0, -1)
  if (!pattern || pattern.startsWith('/')) return null

  const segments = pattern.split('/')
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' || /^[A-Za-z]:/.test(segment))) return null
  for (const segment of segments) {
    if (segment !== '**' && segment.includes('**')) return null
  }

  return { negated, segments }
}

function compileWorkspaceGlobSegment(segment: string): RegExp {
  let expression = '^'
  for (const character of segment) {
    if (character === '*') expression += '.*'
    else if (character === '?') expression += '.'
    else expression += character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`${expression}$`)
}

function isDirectoryPath(targetPath: string): boolean {
  try {
    return fs.statSync(targetPath).isDirectory()
  } catch {
    return false
  }
}

function expandWorkspacePattern(rootDir: string, segments: readonly string[]): string[] {
  const directories = new Set<string>()
  const visited = new Map<string, Set<number>>()

  const visit = (currentDir: string, index: number): void => {
    const visitedIndices = visited.get(currentDir) ?? new Set<number>()
    if (visitedIndices.has(index)) return
    visitedIndices.add(index)
    visited.set(currentDir, visitedIndices)

    if (index === segments.length) {
      if (isDirectoryPath(currentDir)) directories.add(currentDir)
      return
    }

    const segment = segments[index]
    if (segment === '**') {
      // Zero directory levels.
      visit(currentDir, index + 1)
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(currentDir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue
        // Re-enter at the same `**` segment to cover any depth.
        visit(path.join(currentDir, entry.name), index)
      }
      return
    }

    if (segment.includes('*') || segment.includes('?')) {
      const matcher = compileWorkspaceGlobSegment(segment)
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(currentDir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue
        if (entry.name === 'node_modules' || (entry.name.startsWith('.') && !segment.startsWith('.'))) continue
        if (!matcher.test(entry.name)) continue
        visit(path.join(currentDir, entry.name), index + 1)
      }
      return
    }

    if (segment === 'node_modules') return
    const next = path.join(currentDir, segment)
    try {
      const stat = fs.lstatSync(next)
      if (stat.isSymbolicLink() || !stat.isDirectory()) return
    } catch {
      return
    }
    visit(next, index + 1)
  }

  visit(rootDir, 0)
  return [...directories]
}

/**
 * Expands declared workspace patterns under the workspace root. Negated
 * patterns remove matching directories from the positive expansion; a list
 * containing only negations expands to nothing.
 */
function expandWorkspacePatterns(rootDir: string, patterns: readonly string[]): string[] {
  const parsed = patterns
    .map((pattern) => parseWorkspacePattern(pattern))
    .filter((pattern): pattern is WorkspacePattern => pattern !== null)
  if (!parsed.some((pattern) => !pattern.negated)) return []

  const directories = new Set<string>()
  for (const pattern of parsed) {
    if (pattern.negated) continue
    for (const directory of expandWorkspacePattern(rootDir, pattern.segments)) {
      directories.add(directory)
    }
  }
  for (const pattern of parsed) {
    if (!pattern.negated) continue
    for (const directory of expandWorkspacePattern(rootDir, pattern.segments)) {
      directories.delete(directory)
    }
  }
  return [...directories]
}

/**
 * Selects the invoking app and resolves its configured workspace packages.
 * Keep that app selected even if none of its module owners are workspace packages.
 */
type InstalledWorkspaceDetection = {
  appDir: string
  packages: Map<string, PackageInfo>
  matchedConfiguredOwner: boolean
}

function detectInstalledManagedWorkspaceApp(cwd: string, nodeModulesRoot: string): InstalledWorkspaceDetection | null {
  const patterns = readWorkspacePatterns(nodeModulesRoot)
  if (patterns.length === 0) return null

  let appDir = cwd
  const packages = new Map<string, PackageInfo>()
  if (path.resolve(cwd) === path.resolve(nodeModulesRoot)) {
    if (!fs.existsSync(path.join(cwd, 'src', 'modules.ts'))) {
      appDir = detectAppDir(nodeModulesRoot, true)
    }
  } else {
    while (!fs.existsSync(path.join(appDir, 'src', 'modules.ts'))) {
      if (fs.existsSync(path.join(appDir, 'package.json'))) {
        return { appDir, packages, matchedConfiguredOwner: false }
      }
      const parent = path.dirname(appDir)
      if (parent === appDir || path.resolve(appDir) === path.resolve(nodeModulesRoot)) {
        return { appDir: cwd, packages, matchedConfiguredOwner: false }
      }
      appDir = parent
    }
  }

  const configPath = path.join(appDir, 'src', 'modules.ts')
  let entries: ModuleEntry[]
  try {
    entries = readEnabledModulesFromConfig(configPath)
  } catch {
    return { appDir, packages, matchedConfiguredOwner: false }
  }
  const configuredPackageNames = new Set<string>()
  for (const entry of entries) {
    if (typeof entry.from !== 'string' || entry.from.length === 0) continue
    if (entry.from === '@app' || entry.from.startsWith('@app/')) continue
    configuredPackageNames.add(entry.from)
  }
  if (configuredPackageNames.size === 0) return { appDir, packages, matchedConfiguredOwner: false }

  let matchedConfiguredOwner = false
  for (const workspaceDir of expandWorkspacePatterns(nodeModulesRoot, patterns)) {
    const manifestPath = path.join(workspaceDir, 'package.json')
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
      const name: unknown = manifest?.name
      if (typeof name !== 'string' || packages.has(name)) continue
      const modulesPath = path.join(workspaceDir, 'src', 'modules')
      if (!isDirectoryPath(modulesPath)) continue
      packages.set(name, {
        name,
        version: typeof manifest.version === 'string' ? manifest.version : null,
        path: workspaceDir,
        modulesPath,
      })
      if (configuredPackageNames.has(name)) matchedConfiguredOwner = true
    } catch {
      // Ignore malformed or unreadable workspace package manifests.
    }
  }

  return { appDir, packages, matchedConfiguredOwner }
}

function detectMonorepoFromNodeModules(appDir: string): {
  isMonorepo: boolean
  monorepoRoot: string | null
  nodeModulesRoot: string | null
  workspace?: InstalledWorkspaceDetection
} {
  // Find where node_modules/@open-mercato/core is located (may be hoisted)
  const nodeModulesRoots = findNodeModulesRoots(appDir)
  const nodeModulesRoot = nodeModulesRoots[0] ?? null
  if (!nodeModulesRoot) {
    return { isMonorepo: false, monorepoRoot: null, nodeModulesRoot: null }
  }

  const corePkgPath = path.join(nodeModulesRoot, 'node_modules', '@open-mercato', 'core')

  const workspaceCoreModules = path.join(nodeModulesRoot, 'packages', 'core', 'src', 'modules')
  if (fs.existsSync(workspaceCoreModules)) {
    return { isMonorepo: true, monorepoRoot: nodeModulesRoot, nodeModulesRoot }
  }

  try {
    const stat = fs.lstatSync(corePkgPath)
    if (stat.isSymbolicLink()) {
      // It's a symlink - we're in monorepo dev mode
      // Resolve the symlink to find the monorepo root
      const realPath = fs.realpathSync(corePkgPath)
      // realPath is something like /path/to/monorepo/packages/core
      // monorepo root is 2 levels up
      const monorepoRoot = path.dirname(path.dirname(realPath))
      return { isMonorepo: true, monorepoRoot, nodeModulesRoot }
    }
  } catch {
    // Package doesn't exist yet or error reading - assume production mode
    return { isMonorepo: false, monorepoRoot: null, nodeModulesRoot }
  }

  let fallbackWorkspace: InstalledWorkspaceDetection | undefined
  for (const candidateRoot of nodeModulesRoots) {
    const candidateCorePath = path.join(candidateRoot, 'node_modules', '@open-mercato', 'core')
    try {
      if (!fs.lstatSync(candidateCorePath).isDirectory()) continue
    } catch {
      continue
    }
    const workspace = detectInstalledManagedWorkspaceApp(appDir, candidateRoot)
    if (!workspace) continue
    if (workspace.matchedConfiguredOwner) {
      return { isMonorepo: true, monorepoRoot: candidateRoot, nodeModulesRoot: candidateRoot, workspace }
    }
    fallbackWorkspace ??= workspace
  }
  return { isMonorepo: false, monorepoRoot: null, nodeModulesRoot, workspace: fallbackWorkspace }
}

export function createResolver(cwd: string = process.cwd()): PackageResolver {
  // First detect if we're in a monorepo by checking if node_modules packages are symlinks
  const { isMonorepo: _isMonorepo, monorepoRoot, nodeModulesRoot, workspace } = detectMonorepoFromNodeModules(cwd)
  // In workspaces with hoisted real directories, package sources live under the discovered node_modules root.
  const rootDir = monorepoRoot ?? nodeModulesRoot ?? cwd

  // shouldResolveAppFromRoot: true when we have a workspace/install root that differs from cwd
  // (monorepo symlinks detected, or node_modules root found above cwd)
  const shouldResolveAppFromRoot =
    _isMonorepo || (nodeModulesRoot !== null && path.resolve(nodeModulesRoot) !== path.resolve(cwd))

  // The app directory depends on context:
  // - When cwd is itself an app directory under <rootDir>/apps, prefer it over workspace fallbacks
  // - In monorepo: use detectAppDir to find apps/mercato or similar
  // - When symlinks not detected (e.g. Docker volume node_modules): still use apps/mercato if present at rootDir
  // - Otherwise: app is at cwd
  const invokingAppDir = isInvokingWorkspaceAppDirectory(cwd, rootDir) ? path.resolve(cwd) : null
  const appDir = invokingAppDir ?? workspace?.appDir ?? (() => {
    const candidateAppDir = shouldResolveAppFromRoot ? detectAppDir(rootDir, true) : rootDir
    return _isMonorepo
      ? candidateAppDir
      : shouldResolveAppFromRoot && candidateAppDir !== rootDir && fs.existsSync(candidateAppDir)
        ? candidateAppDir
        : cwd
  })()

  const useLegacyWorkspacePaths = _isMonorepo && !workspace
  const workspacePackages = _isMonorepo ? workspace?.packages : undefined
  const getPackageRoot = (from?: string): string =>
    workspacePackages?.get(from || '@open-mercato/core')?.path ?? pkgRootFor(rootDir, from, useLegacyWorkspacePaths, appDir)
  const getPackageModules = (from?: string): string =>
    workspacePackages?.get(from || '@open-mercato/core')?.modulesPath ?? pkgDirFor(rootDir, from, useLegacyWorkspacePaths, appDir)
  const isWorkspacePackage = (packageName: string): boolean => {
    if (!_isMonorepo) return false
    if (workspacePackages) return workspacePackages.has(packageName)
    const packageRoot = path.resolve(pkgRootFor(rootDir, packageName, true, appDir))
    const packagesRoot = path.resolve(rootDir, 'packages')
    const relative = path.relative(packagesRoot, packageRoot)
    return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
  }
  const isInstalledCoreWorkspace = (): boolean => _isMonorepo && workspace !== undefined

  const resolver: PackageResolver = {
    isMonorepo: () => _isMonorepo,

    getRootDir: () => rootDir,

    getAppDir: () => appDir,

    getOutputDir: () => {
      // Output is ALWAYS .mercato/generated relative to app directory
      return path.join(appDir, '.mercato', 'generated')
    },

    getModulesConfigPath: () => path.join(appDir, 'src', 'modules.ts'),

    discoverPackages: () => {
      if (!(workspacePackages && _isMonorepo)) {
        return _isMonorepo
          ? discoverPackagesInMonorepo(rootDir)
          : discoverPackagesInNodeModules(rootDir, appDir)
      }
      const packages = new Map<string, PackageInfo>()
      for (const pkg of discoverPackagesInNodeModules(rootDir, appDir)) packages.set(pkg.name, pkg)
      for (const [name, pkg] of workspacePackages) packages.set(name, pkg)
      return [...packages.values()]
    },

    loadEnabledModules: () => {
      const enabled = loadEnabledModulesFromConfig(appDir)
      const coreModulesDir = getPackageModules('@open-mercato/core')
      const integrations = resolveLegacyWmsIntegrations(enabled, appDir, coreModulesDir)
      return redirectMovedCoreModules([...enabled, ...integrations], resolver)
    },

    getModulePaths: (entry: ModuleEntry) => {
      const appBase = path.resolve(appDir, 'src/modules', entry.id)
      const pkgModulesRoot = getPackageModules(entry.from)
      const pkgBase = path.join(pkgModulesRoot, entry.id)
      return { appBase, pkgBase }
    },

    getModuleImportBase: (entry: ModuleEntry) => {
      // Prefer @app overrides at import-time; fall back to provided package alias
      const from = entry.from || '@open-mercato/core'
      return {
        appBase: `@/modules/${entry.id}`,
        pkgBase: `${from}/modules/${entry.id}`,
      }
    },

    getPackageOutputDir: (packageName: string) => {
      if (packageName === '@app') {
        // App output goes to .mercato/generated
        return path.join(appDir, '.mercato', 'generated')
      }
      const pkgRoot = getPackageRoot(packageName)
      return path.join(pkgRoot, 'generated')
    },

    getPackageRoot,
    isWorkspacePackage,
    isInstalledCoreWorkspace,
  }
  return resolver
}

/**
 * Resolve the CLI execution environment as a plain value-object.
 * Call once at subsystem init; use the returned object for all path decisions.
 */
export function resolveEnvironment(cwd: string = process.cwd()): CliEnvironment {
  const resolver = createResolver(cwd)
  const _isMonorepo = resolver.isMonorepo()
  const rootDir = resolver.getRootDir()
  const appDir = resolver.getAppDir()
  return {
    mode: _isMonorepo ? 'monorepo' : 'standalone',
    rootDir,
    appDir,
    packageRoot: resolver.getPackageRoot,
  }
}

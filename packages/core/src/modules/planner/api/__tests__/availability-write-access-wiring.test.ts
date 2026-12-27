import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import * as ts from 'typescript'

const API_ROOT = resolve(__dirname, '..')
const WRITE_ACTIONS = ['create', 'update', 'delete'] as const
const WRITE_METHODS = new Set(['POST', 'PUT', 'DELETE'])

function parseRoute(fileName: string): ts.SourceFile {
  const source = readFileSync(resolve(API_ROOT, fileName), 'utf8')
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
}

function propertyName(name: ts.PropertyName): string | null {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : null
}

function findObjectProperty(object: ts.ObjectLiteralExpression, name: string): ts.PropertyAssignment {
  const property = object.properties.find(
    (candidate): candidate is ts.PropertyAssignment =>
      ts.isPropertyAssignment(candidate) && propertyName(candidate.name) === name,
  )
  if (!property) throw new Error(`Missing ${name} property`)
  return property
}

function isIdentifierCall(call: ts.CallExpression, name: string): boolean {
  return ts.isIdentifier(call.expression) && call.expression.text === name
}

function isCommandBusExecute(call: ts.CallExpression): boolean {
  return (
    ts.isPropertyAccessExpression(call.expression) &&
    ts.isIdentifier(call.expression.expression) &&
    call.expression.expression.text === 'commandBus' &&
    call.expression.name.text === 'execute'
  )
}

function findCrudMapInputs(sourceFile: ts.SourceFile): Map<string, ts.Expression | ts.MethodDeclaration> {
  let config: ts.ObjectLiteralExpression | null = null
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'makeCrudRoute' &&
      ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      config = node.arguments[0]
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  if (!config) throw new Error('Missing makeCrudRoute configuration')

  const actionsInitializer = findObjectProperty(config, 'actions').initializer
  if (!ts.isObjectLiteralExpression(actionsInitializer)) throw new Error('actions must be an object literal')

  const mapInputs = new Map<string, ts.Expression | ts.MethodDeclaration>()
  for (const action of WRITE_ACTIONS) {
    const actionInitializer = findObjectProperty(actionsInitializer, action).initializer
    if (!ts.isObjectLiteralExpression(actionInitializer)) throw new Error(`${action} action must be an object literal`)
    const methodProp = actionInitializer.properties.find(
      (candidate): candidate is ts.MethodDeclaration =>
        ts.isMethodDeclaration(candidate) && propertyName(candidate.name) === 'mapInput',
    )
    mapInputs.set(action, methodProp ?? findObjectProperty(actionInitializer, 'mapInput').initializer)
  }
  return mapInputs
}

function unwrapParens(expression: ts.Expression): ts.Expression {
  let current = expression
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression
  }
  return current
}

function contains(
  node: ts.Node,
  matches: (candidate: ts.Node) => boolean,
  options?: { skipNestedFunctions?: boolean },
): boolean {
  if (options?.skipNestedFunctions && ts.isFunctionLike(node)) return false
  if (matches(node)) return true
  return ts.forEachChild(node, (child) => contains(child, matches, options) || undefined) === true
}

function exportedWriteHandlers(sourceFile: ts.SourceFile): Map<string, ts.ConciseBody> {
  const handlers = new Map<string, ts.ConciseBody>()
  for (const statement of sourceFile.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.modifiers?.some(isExport)) {
      if (statement.name && WRITE_METHODS.has(statement.name.text) && statement.body) {
        handlers.set(statement.name.text, statement.body)
      }
    }
    if (ts.isVariableStatement(statement) && statement.modifiers?.some(isExport)) {
      for (const { name, initializer } of statement.declarationList.declarations) {
        if (!ts.isIdentifier(name) || !WRITE_METHODS.has(name.text)) continue
        const unwrapped = initializer ? unwrapParens(initializer) : undefined
        if (!unwrapped || !(ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped))) {
          throw new Error(`Unsupported write handler: ${name.text}`)
        }
        handlers.set(name.text, unwrapped.body)
      }
    }
  }
  return handlers
}

function isExport(modifier: ts.ModifierLike): boolean {
  return modifier.kind === ts.SyntaxKind.ExportKeyword
}

function isConstVariableStatement(statement: ts.VariableStatement): boolean {
  return (statement.declarationList.flags & ts.NodeFlags.Const) !== 0
}

type GuardFlow = {
  guardNames: readonly string[]
  hasBoundary: (node: ts.Node) => boolean
  location: string
}

type FlowResult =
  | { ok: true; guarded: boolean | null }
  | { ok: false; message: string }

function checkBoundary(node: ts.Node, guarded: boolean, flow: GuardFlow): { ok: true } | { ok: false; message: string } {
  if (!guarded && flow.hasBoundary(node)) {
    const { line } = node.getSourceFile().getLineAndCharacterOfPosition(node.getStart())
    return {
      ok: false,
      message: `${flow.location}:${line + 1} can reach a write boundary before awaiting its access guard`,
    }
  }
  return { ok: true }
}

function awaitsGuard(expression: ts.Expression | undefined, names: readonly string[]): boolean {
  if (!expression) return false
  const unwrapped = unwrapParens(expression)
  if (!ts.isAwaitExpression(unwrapped)) return false
  const call = unwrapParens(unwrapped.expression)
  return ts.isCallExpression(call) && names.some((name) => isIdentifierCall(call, name))
}

function containsGuardCall(node: ts.Node, guardNames: readonly string[]): boolean {
  return contains(
    node,
    (candidate) =>
      ts.isCallExpression(candidate) &&
      guardNames.some((name) => isIdentifierCall(candidate, name)),
    { skipNestedFunctions: true },
  )
}

function joinFlow(first: boolean | null, second: boolean | null): boolean | null {
  if (first === null) return second
  if (second === null) return first
  return first && second
}

const directGuard = ['assertAvailabilityWriteAccess'] as const
const commandBoundary = (node: ts.Node) => ts.isCallExpression(node) && isCommandBusExecute(node)
const returnBoundary = (node: ts.Node) => ts.isReturnStatement(node)
const hasCommandBoundary = (node: ts.Node) => contains(node, commandBoundary)
const hasReturnBoundary = (node: ts.Node) => contains(node, returnBoundary, { skipNestedFunctions: true })

function collectVerifiedGuardHelperNames(statement: ts.Statement, flow: GuardFlow): string[] {
  const candidates: Array<{ name: string; body: ts.Block }> = []
  if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
    candidates.push({ name: statement.name.text, body: statement.body })
  } else if (ts.isVariableStatement(statement) && isConstVariableStatement(statement)) {
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue
      const initializer = unwrapParens(declaration.initializer)
      if ((ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) && ts.isBlock(initializer.body)) {
        candidates.push({ name: declaration.name.text, body: initializer.body })
      }
    }
  }

  const verified: string[] = []
  for (const candidate of candidates) {
    const helperFlow: GuardFlow = {
      guardNames: flow.guardNames,
      hasBoundary: (node) => hasReturnBoundary(node) || flow.hasBoundary(node),
      location: `${flow.location}:${candidate.name}`,
    }
    const helperResult = analyzeFlow(candidate.body, false, helperFlow)
    if (helperResult.ok && helperResult.guarded === true) {
      verified.push(candidate.name)
    }
  }
  return verified
}

function analyzeFlow(statement: ts.Statement, guarded: boolean, flow: GuardFlow): FlowResult {
  if (ts.isBlock(statement)) {
    let next: boolean | null = guarded
    let activeFlow = flow
    for (const child of statement.statements) {
      if (next === null) break
      const result = analyzeFlow(child, next, activeFlow)
      if (!result.ok) return result
      next = result.guarded
      const verifiedHelpers = collectVerifiedGuardHelperNames(child, activeFlow)
      if (verifiedHelpers.length > 0) {
        activeFlow = { ...activeFlow, guardNames: [...activeFlow.guardNames, ...verifiedHelpers] }
      }
    }
    return { ok: true, guarded: next }
  }

  if (ts.isIfStatement(statement)) {
    const conditionCheck = checkBoundary(statement.expression, guarded, flow)
    if (!conditionCheck.ok) return conditionCheck
    const consequent = analyzeFlow(statement.thenStatement, guarded, flow)
    if (!consequent.ok) return consequent
    const alternate = statement.elseStatement
      ? analyzeFlow(statement.elseStatement, guarded, flow)
      : { ok: true as const, guarded }
    if (!alternate.ok) return alternate
    return { ok: true, guarded: joinFlow(consequent.guarded, alternate.guarded) }
  }

  if (ts.isTryStatement(statement)) {
    if (statement.finallyBlock) {
      return { ok: false, message: `${flow.location} needs explicit finally-block analysis` }
    }
    const body = analyzeFlow(statement.tryBlock, guarded, flow)
    if (!body.ok) return body
    if (!statement.catchClause) return body
    const caught = analyzeFlow(statement.catchClause.block, guarded, flow)
    if (!caught.ok) return caught
    return { ok: true, guarded: joinFlow(body.guarded, caught.guarded) }
  }

  const boundaryCheck = checkBoundary(statement, guarded, flow)
  if (!boundaryCheck.ok) return boundaryCheck
  if (ts.isReturnStatement(statement) || ts.isThrowStatement(statement)) {
    return { ok: true, guarded: null }
  }
  const nowGuarded =
    guarded ||
    (ts.isExpressionStatement(statement) && awaitsGuard(statement.expression, flow.guardNames)) ||
    (ts.isVariableStatement(statement) &&
      statement.declarationList.declarations.some(({ initializer }) => awaitsGuard(initializer, flow.guardNames)))
  return { ok: true, guarded: nowGuarded }
}

function inspectFlow(statement: ts.Statement, guarded: boolean, flow: GuardFlow): boolean | null {
  const result = analyzeFlow(statement, guarded, flow)
  if (!result.ok) throw new Error(result.message)
  return result.guarded
}

function flattenIfChain(statement: ts.IfStatement): {
  branches: Array<{ condition: ts.Expression; body: ts.Statement }>
  elseBranch?: ts.Statement
} {
  const branches: Array<{ condition: ts.Expression; body: ts.Statement }> = []
  let current: ts.IfStatement | undefined = statement
  let elseBranch: ts.Statement | undefined
  while (current) {
    branches.push({ condition: current.expression, body: current.thenStatement })
    if (current.elseStatement && ts.isIfStatement(current.elseStatement)) {
      current = current.elseStatement
    } else {
      elseBranch = current.elseStatement
      current = undefined
    }
  }
  return { branches, elseBranch }
}

function resolveCrudMapperBody(
  mapper: ts.Expression | ts.MethodDeclaration,
  action: (typeof WRITE_ACTIONS)[number],
): ts.Block {
  if (ts.isMethodDeclaration(mapper) && mapper.body) {
    return mapper.body
  }
  if (!ts.isMethodDeclaration(mapper)) {
    const unwrapped = unwrapParens(mapper)
    if ((ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)) && ts.isBlock(unwrapped.body)) {
      return unwrapped.body
    }
  }
  throw new Error(`Missing CRUD mapInput block: ${action}`)
}

function assertCrudMapInput(
  mapper: ts.Expression | ts.MethodDeclaration,
  action: (typeof WRITE_ACTIONS)[number],
  location = `availability.ts:${action}`,
): void {
  const body = resolveCrudMapperBody(mapper, action)
  const flow: GuardFlow = { guardNames: directGuard, hasBoundary: hasReturnBoundary, location }
  expect(hasReturnBoundary(body)).toBe(true)

  if (action === 'create') {
    inspectFlow(body, false, flow)
    return
  }

  const requiredTargetBranches = action === 'update' ? 2 : 1
  if (analyzeFlow(body, false, flow).ok) return

  let guarded = false
  let targetGuardBranches = 0
  let activeFlow = flow

  for (const statement of body.statements) {
    if (guarded) {
      const next = inspectFlow(statement, true, activeFlow)
      if (next === null) break
      guarded = next
      continue
    }

    if (ts.isIfStatement(statement) && containsGuardCall(statement, activeFlow.guardNames)) {
      const { branches, elseBranch } = flattenIfChain(statement)
      let allBranchesGuarded = true
      for (const branch of branches) {
        const conditionCheck = checkBoundary(branch.condition, false, activeFlow)
        if (!conditionCheck.ok) throw new Error(conditionCheck.message)
        const branchEnd = inspectFlow(branch.body, false, activeFlow)
        const branchGuarded =
          branchEnd === true ||
          (branchEnd === null && containsGuardCall(branch.body, activeFlow.guardNames))
        if (!branchGuarded) {
          const { line } = branch.body.getSourceFile().getLineAndCharacterOfPosition(branch.body.getStart())
          throw new Error(
            `${activeFlow.location}:${line + 1} target branch can exit without awaiting its access guard`,
          )
        }
        targetGuardBranches += 1
      }

      if (elseBranch) {
        const elseEnd = inspectFlow(elseBranch, false, activeFlow)
        if (elseEnd === false) {
          allBranchesGuarded = false
        }
      } else {
        allBranchesGuarded = false
      }

      if (allBranchesGuarded) {
        guarded = true
      }
      continue
    }

    if (ts.isReturnStatement(statement)) {
      if (targetGuardBranches < requiredTargetBranches) {
        const { line } = statement.getSourceFile().getLineAndCharacterOfPosition(statement.getStart())
        throw new Error(
          `${activeFlow.location}:${line + 1} can reach a write boundary before guarding all ${requiredTargetBranches} target branches (found ${targetGuardBranches})`,
        )
      }
      break
    }

    const next = inspectFlow(statement, false, activeFlow)
    if (next === null) break
    guarded = next

    const verifiedHelpers = collectVerifiedGuardHelperNames(statement, activeFlow)
    if (verifiedHelpers.length > 0) {
      activeFlow = { ...activeFlow, guardNames: [...activeFlow.guardNames, ...verifiedHelpers] }
    }
  }

  if (!guarded && targetGuardBranches < requiredTargetBranches) {
    throw new Error(
      `${activeFlow.location} must guard at least ${requiredTargetBranches} target branch(es), found ${targetGuardBranches}`,
    )
  }
}

function assertHandler(body: ts.ConciseBody, location: string): void {
  const flow: GuardFlow = { guardNames: directGuard, hasBoundary: hasCommandBoundary, location }
  expect(hasCommandBoundary(body)).toBe(true)
  if (!ts.isBlock(body)) {
    const check = checkBoundary(body, false, flow)
    if (!check.ok) throw new Error(check.message)
    return
  }

  inspectFlow(body, false, flow)
}

describe('planner availability write authorization wiring (#3883)', () => {
  test('CRUD mapInputs authorize each branch with a known target before returning to the factory', () => {
    const mapInputs = findCrudMapInputs(parseRoute('availability.ts'))
    expect([...mapInputs.keys()].sort()).toEqual([...WRITE_ACTIONS].sort())
    for (const action of WRITE_ACTIONS) {
      const mapper = mapInputs.get(action)
      if (!mapper) throw new Error(`Missing ${action} mapInput`)
      assertCrudMapInput(mapper, action)
    }
  })

  test('every custom write handler asserts access before command execution', () => {
    const guardedHandlers: string[] = []
    for (const fileName of ['availability-weekly.ts', 'availability-date-specific.ts']) {
      for (const [method, body] of exportedWriteHandlers(parseRoute(fileName))) {
        const location = `${fileName}:${method}`
        assertHandler(body, location)
        guardedHandlers.push(location)
      }
    }

    expect(guardedHandlers.sort()).toEqual([
      'availability-date-specific.ts:POST',
      'availability-weekly.ts:POST',
    ])
  })

  test('discovers arrow and function expressions and checks commands in each branch', () => {
    const source = ts.createSourceFile('fixtures.ts', `
      export const PUT = async () => {
        if (condition) {
          await assertAvailabilityWriteAccess()
          return commandBus.execute()
        }
        return commandBus.execute()
      }
      export const DELETE = async function () {
        if (condition) {
          await assertAvailabilityWriteAccess()
        } else {
          await assertAvailabilityWriteAccess()
        }
        return commandBus.execute()
      }
      export const POST = async () => {
        const checkAccess = async () => {
          if (condition) {
            await assertAvailabilityWriteAccess()
          }
        }
        await checkAccess()
        return commandBus.execute()
      }
    `, ts.ScriptTarget.Latest, true)
    const handlers = exportedWriteHandlers(source)
    expect([...handlers.keys()]).toEqual(['PUT', 'DELETE', 'POST'])
    const update = handlers.get('PUT')
    const remove = handlers.get('DELETE')
    const create = handlers.get('POST')
    if (!update || !remove || !create) throw new Error('Missing fixture write handler')
    expect(() => assertHandler(update, 'fixtures.ts:PUT')).toThrow('before awaiting its access guard')
    expect(() => assertHandler(remove, 'fixtures.ts:DELETE')).not.toThrow()
    expect(() => assertHandler(create, 'fixtures.ts:POST')).toThrow('before awaiting its access guard')
  })

  test('checks CRUD target branches structurally regardless of predicate formatting or statement position', () => {
    const validSource = ts.createSourceFile('crud-valid.ts', `
      makeCrudRoute({
        actions: {
          create: {
            mapInput: async () => {
              const helper = () => { return true }
              await assertAvailabilityWriteAccess()
              return { ok: helper() }
            },
          },
          update: {
            mapInput: async () => {
              const hasExistingTarget = Boolean(
                record &&
                subjectType &&
                subjectId
              )
              const hasProposedTarget = Boolean((subjectType && subjectId))
              if ((hasExistingTarget)) {
                await assertAvailabilityWriteAccess()
              } else if (hasProposedTarget) {
                await assertAvailabilityWriteAccess()
              }
              const result = { ...parsed }
              return result
            },
          },
          delete: {
            mapInput: async () => {
              const hasRecord = Boolean(record)
              if ((hasRecord)) {
                await assertAvailabilityWriteAccess()
              }
              const payload = { id }
              return payload
            },
          },
        },
      })
    `, ts.ScriptTarget.Latest, true)

    const requireMapper = (
      mappers: Map<string, ts.Expression | ts.MethodDeclaration>,
      action: (typeof WRITE_ACTIONS)[number],
    ): ts.Expression | ts.MethodDeclaration => {
      const mapper = mappers.get(action)
      if (!mapper) throw new Error(`Missing ${action} fixture`)
      return mapper
    }

    const validMappers = findCrudMapInputs(validSource)
    for (const action of WRITE_ACTIONS) {
      expect(() => assertCrudMapInput(requireMapper(validMappers, action), action, `crud-valid.ts:${action}`)).not.toThrow()
    }

    const brokenSource = ts.createSourceFile('crud-broken.ts', `
      makeCrudRoute({
        actions: {
          create: {
            mapInput: async () => {
              if (condition) {
                await assertAvailabilityWriteAccess()
              }
              return parsed
            },
          },
          update: {
            mapInput: async () => {
              if (hasExistingTarget) {
                if (flag) {
                  await assertAvailabilityWriteAccess()
                }
              } else if (hasProposedTarget) {
                await assertAvailabilityWriteAccess()
              }
              return parsed
            },
          },
          delete: {
            mapInput: async () => {
              if (bypass) {
                return { id }
              }
              if (record) {
                await assertAvailabilityWriteAccess()
              }
              return { id }
            },
          },
        },
      })
    `, ts.ScriptTarget.Latest, true)

    const brokenMappers = findCrudMapInputs(brokenSource)
    expect(() => assertCrudMapInput(requireMapper(brokenMappers, 'create'), 'create', 'crud-broken.ts:create')).toThrow(
      'before awaiting its access guard',
    )
    expect(() => assertCrudMapInput(requireMapper(brokenMappers, 'update'), 'update', 'crud-broken.ts:update')).toThrow(
      'target branch can exit without awaiting its access guard',
    )
    expect(() => assertCrudMapInput(requireMapper(brokenMappers, 'delete'), 'delete', 'crud-broken.ts:delete')).toThrow(
      'before awaiting its access guard',
    )

    const missingFallbackSource = ts.createSourceFile('crud-missing-fallback.ts', `
      makeCrudRoute({
        actions: {
          create: {
            mapInput: async () => {
              await assertAvailabilityWriteAccess()
              return parsed
            },
          },
          update: {
            mapInput: async () => {
              if (hasExistingTarget) {
                await assertAvailabilityWriteAccess()
              }
              return parsed
            },
          },
          delete: {
            mapInput: async () => {
              if (record) {
                await assertAvailabilityWriteAccess()
              }
              return { id }
            },
          },
        },
      })
    `, ts.ScriptTarget.Latest, true)

    const missingFallbackMappers = findCrudMapInputs(missingFallbackSource)
    expect(() =>
      assertCrudMapInput(requireMapper(missingFallbackMappers, 'update'), 'update', 'crud-missing-fallback.ts:update'),
    ).toThrow('before guarding all 2 target branches')
  })
})

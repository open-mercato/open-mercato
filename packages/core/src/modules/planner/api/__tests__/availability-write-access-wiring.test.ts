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

function findCrudMapInputs(sourceFile: ts.SourceFile): Map<string, ts.Expression> {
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

  const mapInputs = new Map<string, ts.Expression>()
  for (const action of WRITE_ACTIONS) {
    const actionInitializer = findObjectProperty(actionsInitializer, action).initializer
    if (!ts.isObjectLiteralExpression(actionInitializer)) throw new Error(`${action} action must be an object literal`)
    mapInputs.set(action, findObjectProperty(actionInitializer, 'mapInput').initializer)
  }
  return mapInputs
}

function contains(node: ts.Node, matches: (node: ts.Node) => boolean): boolean {
  return matches(node) || ts.forEachChild(node, (child) => contains(child, matches) || undefined) === true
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
        if (!initializer || !(ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) {
          throw new Error(`Unsupported write handler: ${name.text}`)
        }
        handlers.set(name.text, initializer.body)
      }
    }
  }
  return handlers
}

function isExport(modifier: ts.ModifierLike): boolean {
  return modifier.kind === ts.SyntaxKind.ExportKeyword
}

type GuardFlow = {
  guardNames: readonly string[]
  isBoundary: (node: ts.Node) => boolean
  location: string
}

function requireGuard(node: ts.Node, guarded: boolean, flow: GuardFlow): void {
  if (!guarded && contains(node, flow.isBoundary)) {
    const { line } = node.getSourceFile().getLineAndCharacterOfPosition(node.getStart())
    throw new Error(`${flow.location}:${line + 1} can reach a write boundary before awaiting its access guard`)
  }
}

function awaitsGuard(expression: ts.Expression | undefined, names: readonly string[]): boolean {
  if (!expression || !ts.isAwaitExpression(expression)) return false
  const call = expression.expression
  return ts.isCallExpression(call) && names.some((name) => isIdentifierCall(call, name))
}

function joinFlow(first: boolean | null, second: boolean | null): boolean | null {
  if (first === null) return second
  if (second === null) return first
  return first && second
}

function inspectFlow(statement: ts.Statement, guarded: boolean, flow: GuardFlow): boolean | null {
  if (ts.isBlock(statement)) {
    let next: boolean | null = guarded
    for (const child of statement.statements) {
      if (next === null) break
      next = inspectFlow(child, next, flow)
    }
    return next
  }

  if (ts.isIfStatement(statement)) {
    requireGuard(statement.expression, guarded, flow)
    const consequent = inspectFlow(statement.thenStatement, guarded, flow)
    const alternate = statement.elseStatement ? inspectFlow(statement.elseStatement, guarded, flow) : guarded
    return joinFlow(consequent, alternate)
  }

  if (ts.isTryStatement(statement)) {
    if (statement.finallyBlock) throw new Error(`${flow.location} needs explicit finally-block analysis`)
    const body = inspectFlow(statement.tryBlock, guarded, flow)
    if (!statement.catchClause) return body
    const caught = inspectFlow(statement.catchClause.block, guarded, flow)
    return joinFlow(body, caught)
  }

  requireGuard(statement, guarded, flow)
  if (ts.isReturnStatement(statement) || ts.isThrowStatement(statement)) return null
  return guarded ||
    (ts.isExpressionStatement(statement) && awaitsGuard(statement.expression, flow.guardNames)) ||
    (ts.isVariableStatement(statement) &&
      statement.declarationList.declarations.some(({ initializer }) => awaitsGuard(initializer, flow.guardNames)))
}

const directGuard = ['assertAvailabilityWriteAccess'] as const
const commandBoundary = (node: ts.Node) => ts.isCallExpression(node) && isCommandBusExecute(node)
const returnBoundary = (node: ts.Node) => ts.isReturnStatement(node)

function assertHandler(body: ts.ConciseBody, location: string): void {
  const flow = { guardNames: directGuard, isBoundary: commandBoundary, location }
  expect(contains(body, commandBoundary)).toBe(true)
  if (!ts.isBlock(body)) {
    requireGuard(body, false, flow)
    return
  }

  if (location === 'availability-date-specific.ts:POST') {
    const handler = body.statements[0]
    if (!ts.isTryStatement(handler)) throw new Error('Missing date-specific write block')
    const declaration = handler.tryBlock.statements
      .filter(ts.isVariableStatement)
      .flatMap((statement) => [...statement.declarationList.declarations])
      .find(({ name }) => ts.isIdentifier(name) && name.text === 'assertDateSpecificAccess')
    const helper = declaration?.initializer
    if (!helper || !ts.isArrowFunction(helper) || !ts.isBlock(helper.body)) {
      throw new Error('Missing date-specific access helper')
    }
    expect(inspectFlow(helper.body, false, { ...flow, isBoundary: returnBoundary })).toBe(true)
    inspectFlow(body, false, { ...flow, guardNames: [...directGuard, 'assertDateSpecificAccess'] })
    return
  }

  inspectFlow(body, false, flow)
}

describe('planner availability write authorization wiring (#3883)', () => {
  test('CRUD mapInputs authorize each branch with a known target before returning to the factory', () => {
    const mapInputs = findCrudMapInputs(parseRoute('availability.ts'))
    for (const [action, mapper] of mapInputs) {
      if (!ts.isArrowFunction(mapper) || !ts.isBlock(mapper.body)) {
        throw new Error(`Missing CRUD mapInput block: ${action}`)
      }
      const flow = { guardNames: directGuard, isBoundary: returnBoundary, location: `availability.ts:${action}` }
      if (action === 'create') {
        expect(contains(mapper.body, returnBoundary)).toBe(true)
        inspectFlow(mapper.body, false, flow)
        continue
      }

      // Update/delete pass unresolved targets to the command for its usual lookup failure.
      const last = mapper.body.statements.at(-1)
      if (!last || !ts.isReturnStatement(last)) throw new Error(`Missing final CRUD return: ${action}`)
      const target = mapper.body.statements.at(-2)
      const condition = action === 'update' ? 'record && subjectType && subjectId' : 'record'
      if (!target || !ts.isIfStatement(target) || target.expression.getText() !== condition) {
        throw new Error(`Missing CRUD target check: ${action}`)
      }
      for (const statement of mapper.body.statements.slice(0, -2)) {
        requireGuard(statement, false, flow)
      }
      expect(inspectFlow(target.thenStatement, false, flow)).toBe(true)
      if (action === 'update') {
        const fallback = target.elseStatement
        if (!fallback || !ts.isIfStatement(fallback) || fallback.expression.getText() !== 'subjectType && subjectId') {
          throw new Error('Missing proposed subject access check')
        }
        expect(inspectFlow(fallback.thenStatement, false, flow)).toBe(true)
        expect(fallback.elseStatement).toBeUndefined()
      } else {
        expect(target.elseStatement).toBeUndefined()
      }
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
    `, ts.ScriptTarget.Latest, true)
    const handlers = exportedWriteHandlers(source)
    expect([...handlers.keys()]).toEqual(['PUT', 'DELETE'])
    const update = handlers.get('PUT')
    const remove = handlers.get('DELETE')
    if (!update || !remove) throw new Error('Missing fixture write handler')
    expect(() => assertHandler(update, 'fixtures.ts:PUT')).toThrow('before awaiting its access guard')
    expect(() => assertHandler(remove, 'fixtures.ts:DELETE')).not.toThrow()
  })
})

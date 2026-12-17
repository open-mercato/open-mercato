import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import ts from 'typescript'

const repoRoot = resolve(__dirname, '../../../..')

// Existing exceptions for authored payment and signal errors and a legacy dashboard response.
const baseline = new Map<string, number>([
  ['packages/core/src/modules/currencies/api/fetch-rates/route.ts', 1],
  ['packages/core/src/modules/dashboards/api/widgets/data/route.ts', 1],
  ['packages/enterprise/src/modules/agent_orchestrator/api/agents/[id]/run/route.ts', 1],
  ['packages/core/src/modules/payment_gateways/api/status/route.ts', 1],
  ['packages/core/src/modules/workflows/api/instances/[id]/signal/route.ts', 1],
])

function propertyValue(node: ts.Node | undefined, name: string): ts.Expression | undefined {
  if (!node || !ts.isObjectLiteralExpression(node)) return undefined
  const property = node.properties.find(
    (entry): entry is ts.PropertyAssignment =>
      ts.isPropertyAssignment(entry) &&
      (ts.isIdentifier(entry.name) || ts.isStringLiteral(entry.name)) &&
      entry.name.text === name,
  )
  return property?.initializer
}

function unwrap(expression: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isNonNullExpression(expression)
  ) {
    expression = expression.expression
  }
  return expression
}

function countRawServerErrorResponses(source: ts.SourceFile): number {
  let violations = 0

  function checkCatch(clause: ts.CatchClause) {
    const caught = clause.variableDeclaration?.name
    if (!caught || !ts.isIdentifier(caught)) return
    const caughtName = caught.text
    const aliases = new Map<string, ts.Expression>()

    function refersToCaught(expression: ts.Expression, seen = new Set<string>()): boolean {
      const target = unwrap(expression)
      if (!ts.isIdentifier(target) || seen.has(target.text)) return false
      if (target.text === caughtName) return true
      const alias = aliases.get(target.text)
      return alias !== undefined && refersToCaught(alias, new Set([...seen, target.text]))
    }

    function containsRawMessage(node: ts.Node, seen = new Set<string>()): boolean {
      if (ts.isPropertyAccessExpression(node) && node.name.text === 'message') {
        if (refersToCaught(node.expression)) return true
      }
      if (ts.isCallExpression(node) && node.expression.getText(source) === 'String') {
        const argument = node.arguments[0]
        if (argument && refersToCaught(argument)) return true
      }
      if (ts.isPropertyAssignment(node)) return containsRawMessage(node.initializer, seen)
      if (ts.isIdentifier(node) && !seen.has(node.text)) {
        const alias = aliases.get(node.text)
        if (alias) return containsRawMessage(alias, new Set([...seen, node.text]))
      }
      return ts.forEachChild(node, (child) => containsRawMessage(child, seen) || undefined) === true
    }

    function returnsRawServerError(expression: ts.Expression): boolean {
      const value = unwrap(ts.isAwaitExpression(expression) ? expression.expression : expression)
      if (!ts.isCallExpression(value) && !ts.isNewExpression(value)) return false
      const [body, init] = value.arguments ?? []
      const method = value.expression.getText(source)

      if (method === 'toRouteErrorResponse') {
        const customBody = propertyValue(init, 'body')
        return customBody !== undefined && containsRawMessage(customBody)
      }

      const status = propertyValue(init, 'status')
      return /^(?:(?:NextResponse|Response)\.)?json$|^(?:NextResponse|Response)$/.test(method) &&
        status !== undefined && /^5\d\d$/.test(status.getText(source)) &&
        body !== undefined && containsRawMessage(body)
    }

    function visitCatch(node: ts.Node) {
      if (ts.isFunctionLike(node) || ts.isCatchClause(node)) return
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        aliases.set(node.name.text, node.initializer)
      }
      if (ts.isReturnStatement(node) && node.expression && returnsRawServerError(node.expression)) {
        violations++
      }
      ts.forEachChild(node, visitCatch)
    }

    visitCatch(clause.block)
  }

  function visit(node: ts.Node) {
    if (ts.isCatchClause(node)) checkCatch(node)
    ts.forEachChild(node, visit)
  }

  visit(source)
  return violations
}

function apiFiles(): string[] {
  return ['apps', 'packages'].flatMap((directory) => {
    const root = join(repoRoot, directory)
    return readdirSync(root, { withFileTypes: true }).flatMap((workspace) => {
      if (!workspace.isDirectory()) return []
      const src = join(root, workspace.name, 'src')
      if (!existsSync(src)) return []
      return readdirSync(src, { withFileTypes: true, recursive: true }).flatMap((entry) => {
        if (!entry.isFile() || !entry.name.endsWith('.ts')) return []
        const parents = relative(src, entry.parentPath).split(sep)
        return parents.includes('api') && !parents.includes('__tests__') ? [join(entry.parentPath, entry.name)] : []
      })
    })
  })
}

it('does not add raw exception messages to API catch responses with a 5xx status', () => {
  const regressions = apiFiles().flatMap((file) => {
    const contents = readFileSync(file, 'utf8')
    if (!/\bcatch\b/.test(contents) || !/\b(?:5\d\d|toRouteErrorResponse)\b/.test(contents)) return []
    const path = relative(repoRoot, file).split(sep).join('/')
    const count = countRawServerErrorResponses(ts.createSourceFile(path, contents, ts.ScriptTarget.Latest, true))
    const allowed = baseline.get(path) ?? 0
    return count > allowed ? [{ path, count, allowed }] : []
  })
  expect(regressions).toEqual([])
})

it.each([
  [`return Response.json({ error: error?.message }, { status: 500 })`, 1],
  [`const details = String(error); return NextResponse.json({ details }, { status: 502 })`, 1],
  [`const caught = error; return toRouteErrorResponse(error, { body: () => ({ error: caught.message }) })`, 1],
  [`return json({ error: error.message }, { status: 409 })`, 0],
  [`return toRouteErrorResponse(error, { body: (message) => ({ error: message }) })`, 0],
])('checks synthetic catch returns (%#)', (body, count) => {
  const source = ts.createSourceFile('fixture.ts', `try {} catch (error) { ${body} }`, ts.ScriptTarget.Latest, true)
  expect(countRawServerErrorResponses(source)).toBe(count)
})

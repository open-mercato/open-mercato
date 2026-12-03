import { readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import fg from 'fast-glob'
import ts from 'typescript-js'
import { matchFeature } from '@open-mercato/shared/lib/auth/featureMatch'

const repoRoot = resolve(__dirname, '../../../..')
const guardNames = new Set(['requireFeatures', 'requiredFeatures'])

function unwrapExpression(expression: ts.Expression | undefined): ts.Expression | undefined {
  while (expression && (
    ts.isParenthesizedExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isSatisfiesExpression(expression) ||
    ts.isTypeAssertionExpression(expression)
  )) {
    expression = expression.expression
  }
  return expression
}

test('backoffice feature guard literals name declared ACL features', () => {
  const files = fg.sync('{apps/*,packages/*,packages/create-app/template}/src/**/*.{ts,tsx,mts,cts}', {
    cwd: repoRoot,
    ignore: [
      '**/{__tests__,__integration__,__fixtures__,fixtures,migrations,node_modules}/**',
      '**/*.{test,spec,generated,d}.{ts,tsx,mts,cts}',
    ],
  }).sort()
  const declared = new Set<string>()
  const guards: Array<{ feature: string; location: string }> = []

  for (const file of files) {
    const content = readFileSync(resolve(repoRoot, file), 'utf8')
    const isAcl = basename(file) === 'acl.ts'
    if (!isAcl && !/\b(?:requireFeatures|requiredFeatures)\b/.test(content)) continue
    const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest)

    function visit(node: ts.Node): void {
      if ((ts.isPropertyAssignment(node) || ts.isVariableDeclaration(node)) &&
        (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name))) {
        const name = node.name.text
        const value = unwrapExpression(node.initializer)
        if (isAcl && name === 'id' && value && ts.isStringLiteralLike(value)) {
          declared.add(value.text)
        }
        if (guardNames.has(name) && value && ts.isArrayLiteralExpression(value)) {
          for (const entry of value.elements) {
            const literal = unwrapExpression(entry)
            if (!literal || !ts.isStringLiteralLike(literal)) continue
            const { line } = source.getLineAndCharacterOfPosition(literal.getStart(source))
            guards.push({ feature: literal.text, location: `${file}:${line + 1}` })
          }
        }
      }
      ts.forEachChild(node, visit)
    }

    visit(source)
  }

  expect(guards.map(({ location }) => location.replace(/:\d+$/, ''))).toEqual(
    expect.arrayContaining([
      'packages/core/src/modules/catalog/analytics.ts',
      'packages/core/src/modules/customers/analytics.ts',
      'packages/core/src/modules/customers/api/todos/route.ts',
    ]),
  )
  const declaredIds = [...declared]
  const undeclared = guards.filter(({ feature }) => {
    if (feature === '*' || feature.endsWith('.*')) {
      return !declaredIds.some((id) => matchFeature(id, feature))
    }
    return !declared.has(feature)
  })
  expect(undeclared).toEqual([])
})

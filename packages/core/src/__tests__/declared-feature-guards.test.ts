import { readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import fg from 'fast-glob'
import ts from 'typescript-js'
import { matchFeature } from '@open-mercato/shared/lib/auth/featureMatch'

const repoRoot = resolve(__dirname, '../../../..')
const guardNames = new Set(['requireFeatures', 'requiredFeatures'])
const legacyGuardNames = new Set(['legacyRequireFeatures', 'legacyRequiredFeatures', 'legacyFeatures'])
const legacyIds = new Set(['customers.view', 'catalog.view'])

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
  const guards: Array<{ feature: string; location: string; legacy: boolean }> = []

  for (const file of files) {
    const content = readFileSync(resolve(repoRoot, file), 'utf8')
    const isAcl = basename(file) === 'acl.ts'
    if (!isAcl && !/\b(?:requireFeatures|requiredFeatures|legacyRequireFeatures|legacyRequiredFeatures|legacyFeatures)\b/.test(content)) continue
    const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest)

    function visit(node: ts.Node): void {
      if ((ts.isPropertyAssignment(node) || ts.isVariableDeclaration(node)) &&
        (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name))) {
        const name = node.name.text
        const value = unwrapExpression(node.initializer)
        if (isAcl && name === 'id' && value && ts.isStringLiteralLike(value)) {
          declared.add(value.text)
        }
        const legacy = legacyGuardNames.has(name)
        if ((guardNames.has(name) || legacy) && value && ts.isArrayLiteralExpression(value)) {
          for (const entry of value.elements) {
            const group = unwrapExpression(entry)
            const elements = legacy && group && ts.isArrayLiteralExpression(group) ? group.elements : [entry]
            for (const element of elements) {
              const literal = unwrapExpression(element)
              if (!literal || !ts.isStringLiteralLike(literal)) continue
              const { line } = source.getLineAndCharacterOfPosition(literal.getStart(source))
              guards.push({ feature: literal.text, location: `${file}:${line + 1}`, legacy })
            }
          }
        }
      }
      ts.forEachChild(node, visit)
    }

    visit(source)
  }

  const primaryGuards = guards.filter(({ legacy }) => !legacy)
  expect(primaryGuards.map(({ location }) => location.replace(/:\d+$/, ''))).toEqual(
    expect.arrayContaining([
      'packages/core/src/modules/catalog/analytics.ts',
      'packages/core/src/modules/customers/analytics.ts',
      'packages/core/src/modules/customers/api/todos/route.ts',
    ]),
  )
  expect(guards.filter(({ feature, legacy }) => legacy && legacyIds.has(feature)).map(
    ({ location }) => location.replace(/:\d+$/, ''),
  )).toEqual(expect.arrayContaining([
    'packages/core/src/modules/catalog/analytics.ts',
    'packages/core/src/modules/customers/analytics.ts',
    'packages/core/src/modules/customers/api/todos/route.ts',
    'packages/core/src/modules/customers/widgets/dashboard/new-customers-kpi/widget.ts',
  ]))
  const declaredIds = [...declared]
  const undeclared = guards.filter(({ feature, legacy }) => {
    if (legacy) return !legacyIds.has(feature) && !declared.has(feature)
    if (feature === '*' || feature.endsWith('.*')) {
      return !declaredIds.some((id) => matchFeature(id, feature))
    }
    return !declared.has(feature)
  })
  expect(undeclared).toEqual([])
})

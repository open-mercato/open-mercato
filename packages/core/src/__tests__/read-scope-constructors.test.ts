import { globSync, readFileSync } from 'node:fs'
import { join, posix, resolve, sep } from 'node:path'
import ts from 'typescript-js'

const repoRoot = resolve(__dirname, '../../../..')

const UNSAFE_MODULE = 'packages/shared/src/lib/auth/readScopeUnsafe'
const TESTING_MODULE = 'packages/shared/src/lib/testing/readScope'
const READ_SCOPE_MODULE = 'packages/shared/src/lib/auth/readScope'
const UNSAFE_IMPORTERS = new Set([
  'packages/core/src/modules/directory/utils/readScope.ts',
  'packages/shared/src/lib/testing/readScope.ts',
])

const TEST_CODE_PATTERNS = [
  /(?:^|\/)__tests__\//,
  /(?:^|\/)__integration__\//,
  /(?:^|\/)__fixtures__\//,
  /\.test\.[cm]?[jt]sx?$/,
  /\.spec\.[cm]?[jt]sx?$/,
  /^packages\/[^/]+\/src\/helpers\/integration\//,
  /^packages\/[^/]+\/src\/testing\//,
  /(?:^|\/)jest\.setup\.[cm]?[jt]sx?$/,
]
const MODULE_API_PATTERN = /(?:^|\/)modules\/[^/]+\/api\//

type ModuleReference = {
  target: string
  kind: 'import' | 'reexport' | 'dynamic'
  names: string[] | 'all'
}

type ReadScopeViolation = {
  rule: 'unsafe-constructor' | 'testing-in-production' | 'testing-reexport' | 'system-scope-in-api'
  file: string
}

function isTestCode(file: string): boolean {
  return TEST_CODE_PATTERNS.some((pattern) => pattern.test(file))
}

function resolveSpecifier(file: string, specifier: string): string | null {
  let resolved: string
  if (specifier.startsWith('.')) {
    resolved = posix.normalize(posix.join(posix.dirname(file), specifier))
  } else {
    const match = /^@open-mercato\/([^/]+)\/(.+)$/.exec(specifier)
    if (!match) return null
    resolved = `packages/${match[1]}/src/${match[2]}`
  }
  return resolved.replace(/\.(?:[cm]?[jt]sx?)$/, '').replace(/\/index$/, '')
}

function collectReferences(file: string, source: string): ModuleReference[] {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const references: ModuleReference[] = []
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const target = resolveSpecifier(file, node.moduleSpecifier.text)
      if (target) {
        const bindings = node.importClause?.namedBindings
        const names = bindings && ts.isNamedImports(bindings)
          ? bindings.elements.map((entry) => (entry.propertyName ?? entry.name).text)
          : 'all'
        references.push({ target, kind: 'import', names })
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const target = resolveSpecifier(file, node.moduleSpecifier.text)
      if (target) {
        const names = node.exportClause && ts.isNamedExports(node.exportClause)
          ? node.exportClause.elements.map((entry) => (entry.propertyName ?? entry.name).text)
          : 'all'
        references.push({ target, kind: 'reexport', names })
      }
    } else if (
      ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      const [specifier] = node.arguments
      const target = specifier && ts.isStringLiteralLike(specifier) ? resolveSpecifier(file, specifier.text) : null
      if (target) references.push({ target, kind: 'dynamic', names: 'all' })
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return references
}

function findReadScopeViolations(file: string, source: string): ReadScopeViolation[] {
  if (!/readScope|lib\/testing/.test(source)) return []
  const violations: ReadScopeViolation[] = []
  for (const reference of collectReferences(file, source)) {
    if (reference.target === UNSAFE_MODULE && !UNSAFE_IMPORTERS.has(file)) {
      violations.push({ rule: 'unsafe-constructor', file })
    }
    if (reference.target === TESTING_MODULE) {
      if (reference.kind === 'reexport') violations.push({ rule: 'testing-reexport', file })
      else if (!isTestCode(file)) violations.push({ rule: 'testing-in-production', file })
    }
    if (
      reference.target === READ_SCOPE_MODULE
      && MODULE_API_PATTERN.test(file)
      && (reference.names === 'all' || reference.names.includes('systemScope'))
    ) {
      violations.push({ rule: 'system-scope-in-api', file })
    }
  }
  return violations
}

function rulesFor(file: string, source: string): string[] {
  return findReadScopeViolations(file, source).map((violation) => violation.rule)
}

describe('read-scope constructor rules', () => {
  const unsafeImport = `import { unsafeCreateReadScope } from '@open-mercato/shared/lib/auth/readScopeUnsafe'`

  it('flags readScopeUnsafe outside the allowlist, in production and test code', () => {
    expect(rulesFor('packages/core/src/modules/sales/lib/scope.ts', unsafeImport)).toEqual(['unsafe-constructor'])
    expect(rulesFor('packages/core/src/modules/sales/__tests__/scope.test.ts', unsafeImport)).toEqual(['unsafe-constructor'])
    expect(rulesFor(
      'packages/shared/src/lib/auth/other.ts',
      `import { unsafeCreateReadScope as make } from './readScopeUnsafe.js'`,
    )).toEqual(['unsafe-constructor'])
    expect(rulesFor(
      'packages/core/src/modules/sales/lib/lazy.ts',
      `const mod = await import('@open-mercato/shared/lib/auth/readScopeUnsafe')`,
    )).toEqual(['unsafe-constructor'])
    expect(rulesFor(
      'packages/shared/src/lib/auth/index.ts',
      `export { unsafeCreateReadScope } from './readScopeUnsafe'`,
    )).toEqual(['unsafe-constructor'])
  })

  it('allows readScopeUnsafe in the two allowlisted files', () => {
    expect(rulesFor('packages/core/src/modules/directory/utils/readScope.ts', unsafeImport)).toEqual([])
    expect(rulesFor(
      'packages/shared/src/lib/testing/readScope.ts',
      `import { unsafeCreateReadScope } from '../auth/readScopeUnsafe'`,
    )).toEqual([])
  })

  const testingImport = `import { testScope } from '@open-mercato/shared/lib/testing/readScope'`

  it('flags lib/testing/readScope imported from production code', () => {
    expect(rulesFor('packages/core/src/modules/audit_logs/services/actionLogService.ts', testingImport))
      .toEqual(['testing-in-production'])
    expect(rulesFor(
      'packages/shared/src/lib/auth/helper.ts',
      `import { testScope } from '../testing/readScope'`,
    )).toEqual(['testing-in-production'])
    expect(rulesFor(
      'apps/mercato/src/modules/demo/lib/x.ts',
      `const { testScope } = require('@open-mercato/shared/lib/testing/readScope')`,
    )).toEqual(['testing-in-production'])
  })

  it.each([
    'packages/core/src/modules/audit_logs/__tests__/actions.route.test.ts',
    'packages/core/src/modules/audit_logs/__integration__/TC-AUD-023.spec.ts',
    'packages/core/src/modules/audit_logs/__fixtures__/scopes.ts',
    'packages/core/src/modules/audit_logs/lib/scope.test.ts',
    'packages/core/src/modules/audit_logs/lib/scope.spec.tsx',
    'packages/core/src/helpers/integration/readScope.ts',
    'packages/core/src/testing/readScope.ts',
    'apps/mercato/jest.setup.ts',
  ])('allows lib/testing/readScope from test code %s', (file) => {
    expect(rulesFor(file, testingImport)).toEqual([])
  })

  it('flags lib/testing/readScope re-exported from any barrel', () => {
    expect(rulesFor('packages/shared/src/lib/testing/index.ts', `export { testScope } from './readScope'`))
      .toEqual(['testing-reexport'])
    expect(rulesFor('packages/shared/src/lib/testing/index.ts', `export * from './readScope'`))
      .toEqual(['testing-reexport'])
    expect(rulesFor(
      'packages/core/src/helpers/integration/index.ts',
      `export { testScope } from '@open-mercato/shared/lib/testing/readScope'`,
    )).toEqual(['testing-reexport'])
  })

  it('ignores other lib/testing modules', () => {
    expect(rulesFor(
      'packages/shared/src/lib/testing/index.ts',
      `export { bootstrapTest } from './bootstrap'`,
    )).toEqual([])
  })

  const systemScopeImport = `import { systemScope } from '@open-mercato/shared/lib/auth/readScope'`

  it('flags systemScope imported by any file under a module api/ directory', () => {
    expect(rulesFor('packages/core/src/modules/audit_logs/api/audit-logs/actions/route.ts', systemScopeImport))
      .toEqual(['system-scope-in-api'])
    expect(rulesFor('packages/core/src/modules/audit_logs/api/audit-logs/readScope.ts', systemScopeImport))
      .toEqual(['system-scope-in-api'])
    expect(rulesFor(
      'apps/mercato/src/modules/demo/api/items/route.ts',
      `import { systemScope as scope } from '@open-mercato/shared/lib/auth/readScope'`,
    )).toEqual(['system-scope-in-api'])
    expect(rulesFor(
      'packages/core/src/modules/demo/api/helpers.ts',
      `import * as readScope from '@open-mercato/shared/lib/auth/readScope'`,
    )).toEqual(['system-scope-in-api'])
  })

  it('allows systemScope outside api/ and other readScope exports inside api/', () => {
    expect(rulesFor('packages/core/src/modules/audit_logs/workers/backfill.ts', systemScopeImport)).toEqual([])
    expect(rulesFor('packages/core/src/modules/audit_logs/cli.ts', systemScopeImport)).toEqual([])
    expect(rulesFor(
      'packages/core/src/modules/audit_logs/api/audit-logs/actions/route.ts',
      `import { applyReadScopeToKysely, type ReadScope } from '@open-mercato/shared/lib/auth/readScope'`,
    )).toEqual([])
    expect(rulesFor(
      'packages/core/src/modules/audit_logs/api/audit-logs/actions/route.ts',
      `import { resolveReadScope } from '@open-mercato/core/modules/directory/utils/readScope'`,
    )).toEqual([])
  })
})

it('keeps ReadScope constructors behind their allowlists repo-wide', () => {
  const paths = globSync(
    [
      '{apps,packages}/*/{src,server}/**/*.{ts,tsx,js,jsx,mjs,cjs}',
      'packages/create-app/template/src/**/*.{ts,tsx,js,jsx,mjs,cjs}',
      'external/official-modules/packages/*/src/**/*.{ts,tsx,js,jsx,mjs,cjs}',
    ],
    { cwd: repoRoot, exclude: ['**/node_modules/**', '**/dist/**', '**/.mercato/**'] },
  )
  const files = paths.map((file) => file.split(sep).join('/'))
  expect(files).toContain('packages/shared/src/lib/testing/readScope.ts')
  expect(files).toContain('packages/shared/src/lib/testing/index.ts')
  const violations = files.flatMap((file) => findReadScopeViolations(file, readFileSync(join(repoRoot, file), 'utf8')))
  expect(violations).toEqual([])
})

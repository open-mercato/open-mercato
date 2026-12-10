import { globSync, readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import ts from 'typescript-js'

const repoRoot = resolve(__dirname, '../../../..')
const separatelyTracked = new Set([
  'packages/core/src/modules/customers/api/deals/bulk-update-owner/route.ts',
  'packages/core/src/modules/customers/api/deals/bulk-update-stage/route.ts',
  'packages/core/src/modules/dictionaries/api/[dictionaryId]/route.ts',
  'packages/core/src/modules/workflows/api/definitions/[id]/route.ts',
])
const deprecated = new Set(['validateCrudMutationGuard', 'runCrudMutationGuardAfterSuccess'])

function importsLegacyGuard(source: string, file: string): boolean {
  if (!source.includes('mutation-guard')) return false
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest).statements.some((statement) => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) return false
    if (!/(?:^|\/)mutation-guard(?:\.js)?$/.test(statement.moduleSpecifier.text)) return false
    const bindings = statement.importClause?.namedBindings
    if (!bindings || statement.importClause?.isTypeOnly) return false
    return ts.isNamespaceImport(bindings) || bindings.elements.some((entry) =>
      !entry.isTypeOnly && deprecated.has((entry.propertyName ?? entry.name).text),
    )
  })
}

it.each([...deprecated])('detects aliased imports of %s', (name) => {
  const source = `import { ${name} as guard } from '@open-mercato/shared/lib/crud/mutation-guard'`
  expect(importsLegacyGuard(source, 'route.ts')).toBe(true)
})

it('uses registry-aware mutation guards in production callers', () => {
  const paths = globSync(['{apps,packages}/*/{src,server}/**/*.{ts,tsx,js,jsx,mjs,cjs}', 'packages/create-app/template/src/**/*.{ts,tsx,js,jsx}'], {
    cwd: repoRoot,
    exclude: ['**/node_modules/**', '**/__tests__/**', '**/__integration__/**', '**/__fixtures__/**', '**/*.test.*', '**/*.spec.*', 'packages/shared/src/lib/crud/**'],
  })
  const violations = paths.map((file) => file.split(sep).join('/')).filter((file) =>
    !separatelyTracked.has(file) && importsLegacyGuard(readFileSync(join(repoRoot, file), 'utf8'), file),
  )
  expect(paths).toContain(join('packages', 'core', 'src', 'modules', 'forms', 'api', 'helpers.ts'))
  expect(violations).toEqual([])
})

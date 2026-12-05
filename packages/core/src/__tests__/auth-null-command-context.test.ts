import { globSync, readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import * as ts from 'typescript'

const repoRoot = resolve(__dirname, '../../../..')

const NOT_A_COMMAND_CONTEXT = 'auth: null here is an auth result, not a command runtime context'

const allowlist = new Map<string, string>([
  ['packages/shared/src/lib/auth/server.ts', NOT_A_COMMAND_CONTEXT],
  ['packages/shared/src/lib/auth/apiKeyAuthCache.ts', NOT_A_COMMAND_CONTEXT],
  ['packages/shared/src/lib/ai/api-operation-runner.ts', NOT_A_COMMAND_CONTEXT],
  ['packages/core/src/modules/customer_accounts/lib/customerAuth.ts', NOT_A_COMMAND_CONTEXT],
  ['packages/core/src/modules/customer_accounts/lib/customerAuthServer.ts', NOT_A_COMMAND_CONTEXT],
  ['packages/enterprise/src/modules/database_usage/lib/toolAuthorization.ts', NOT_A_COMMAND_CONTEXT],
  ['apps/mercato/src/app/api/[...slug]/route.ts', NOT_A_COMMAND_CONTEXT],
  ['packages/create-app/template/src/app/api/[...slug]/route.ts', NOT_A_COMMAND_CONTEXT],
])

const allowlistedSuffixes = ['/frontend/middleware.ts']

function propertyName(property: ts.ObjectLiteralElementLike): string | null {
  if (ts.isShorthandPropertyAssignment(property)) return property.name.text
  if (!ts.isPropertyAssignment(property)) return null
  const name = property.name
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text
  return null
}

function findProperty(literal: ts.ObjectLiteralExpression, name: string): ts.ObjectLiteralElementLike | undefined {
  return literal.properties.find((property) => propertyName(property) === name)
}

function hasAuthNull(literal: ts.ObjectLiteralExpression): boolean {
  const property = findProperty(literal, 'auth')
  return Boolean(property && ts.isPropertyAssignment(property) && property.initializer.kind === ts.SyntaxKind.NullKeyword)
}

function carriesTenant(literal: ts.ObjectLiteralExpression): boolean {
  if (findProperty(literal, 'tenantId')) return true
  const scope = findProperty(literal, 'organizationScope')
  if (!scope || !ts.isPropertyAssignment(scope)) return false
  return ts.isObjectLiteralExpression(scope.initializer) && Boolean(findProperty(scope.initializer, 'tenantId'))
}

export function findTenantlessAuthNullContexts(fileName: string, text: string): number[] {
  const kind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind)
  const lines: number[] = []
  const visit = (node: ts.Node) => {
    if (ts.isObjectLiteralExpression(node) && hasAuthNull(node) && !carriesTenant(node)) {
      lines.push(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return lines
}

function listProductionFiles(): string[] {
  return globSync(['{apps,packages}/**/src/**/*.{ts,tsx}'], {
    cwd: repoRoot,
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/__tests__/**',
      '**/__integration__/**',
      '**/__fixtures__/**',
      '**/__benchmarks__/**',
      '**/testing/**',
      '**/*.test.*',
      '**/*.spec.*',
    ],
  }).map((file) => file.split(sep).join('/'))
}

function isAllowlisted(file: string): boolean {
  return allowlist.has(file) || allowlistedSuffixes.some((suffix) => file.endsWith(suffix))
}

describe('auth: null command contexts name their tenant (D12)', () => {
  it.each([
    'bus.execute(id, { input, ctx: { container, auth: null, organizationScope: null } })',
    'const ctx = { container, auth: null, organizationScope: { selectedId: null, filterIds: null, allowedIds: null } }',
    "const ctx = { auth: null, 'organizationScope': scope }",
  ])('flags %s', (source) => {
    expect(findTenantlessAuthNullContexts('fixture.ts', source)).toHaveLength(1)
  })

  it.each([
    'const ctx = { container, auth: null, tenantId }',
    'const ctx = { container, auth: null, tenantId: null }',
    'const ctx = { container, auth: null, organizationScope: { tenantId, selectedId: null } }',
    'const ctx = { container, auth, organizationScope: null }',
    'const ctx = { container, auth: buildAuth(), organizationScope: null }',
    '// ctx: { auth: null }',
  ])('does not flag %s', (source) => {
    expect(findTenantlessAuthNullContexts('fixture.ts', source)).toEqual([])
  })

  it('finds no in-repo auth: null context without ctx.tenantId or organizationScope.tenantId', () => {
    const violations: string[] = []
    for (const file of listProductionFiles()) {
      if (isAllowlisted(file)) continue
      const text = readFileSync(join(repoRoot, file), 'utf8')
      if (!/auth\s*:\s*null/.test(text)) continue
      for (const line of findTenantlessAuthNullContexts(file, text)) violations.push(`${file}:${line}`)
    }
    expect(violations).toEqual([])
  })

  it('lists only allowlisted files that still build an auth: null literal without a tenant', () => {
    const stale = [...allowlist.keys()].filter((file) => {
      const text = readFileSync(join(repoRoot, file), 'utf8')
      return findTenantlessAuthNullContexts(file, text).length === 0
    })
    expect(stale).toEqual([])
  })
})

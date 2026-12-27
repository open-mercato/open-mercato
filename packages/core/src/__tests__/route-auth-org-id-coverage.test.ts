import { globSync, readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import ts from 'typescript-js'

const repoRoot = resolve(__dirname, '../../../..')
const EXEMPTIONS_PATH = resolve(__dirname, 'route-auth-org-id-coverage.exemptions.json')

/**
 * Modules hardened under issue #13899. Every staff API route and admin-context helper
 * under these paths MUST resolve organization scope through an authorized resolver
 * (`resolveAuthorizedOrganizationIdForRequest`, `resolveOrganizationScopeForRequest`,
 * or `organizationScopeService`) rather than reading `auth.orgId` or
 * `resolveActiveOrganizationId(auth)` directly.
 *
 * `packages/core/src/modules/forms/api/helpers.ts` is tracked separately under #13898
 * and is the sole temporary exception inside the hardened set.
 */
const HARDENED_API_PREFIXES = [
  'packages/core/src/modules/business_rules/api/',
  'packages/core/src/modules/forms/api/',
  'packages/core/src/modules/currencies/api/',
  'packages/enterprise/src/modules/sso/api/',
  'packages/core/src/modules/query_index/api/',
  'packages/scheduler/src/modules/scheduler/api/',
  'packages/search/src/modules/search/api/',
  'packages/tillio/src/modules/tillio/api/',
  'packages/sync-akeneo/src/modules/sync_akeneo/api/',
  'packages/gus-regon/src/modules/gus_regon/api/',
] as const

const TRACKED_IN_SIBLING_ISSUE = new Set([
  'packages/core/src/modules/forms/api/helpers.ts',
])

const SCOPE_RESOLVER_IMPORTS = new Set([
  'resolveAuthorizedOrganizationIdForRequest',
  'resolveOrganizationScopeForRequest',
  'organizationScopeService',
  'OrganizationScopeService',
  'getAiRequestAuth',
  'requireAdminContext',
])

type AuthOrgIdFinding = {
  file: string
  usages: string[]
  importsScopeResolver: boolean
}

function findDirectAuthOrgIdUsages(file: string, source: string): AuthOrgIdFinding | null {
  if (!/orgId|resolveActiveOrganizationId/.test(source)) return null
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  let importsGetAuth = false
  let importsResolveActive = false
  let importsScopeResolver = false
  const authVars = new Set<string>(['auth'])
  const usages: string[] = []

  const unwrapExpression = (expr: ts.Expression): ts.Expression => {
    let current = expr
    while (
      ts.isParenthesizedExpression(current)
      || ts.isNonNullExpression(current)
      || ts.isAsExpression(current)
      || ts.isSatisfiesExpression(current)
    ) {
      current = current.expression
    }
    return current
  }

  const isGetAuthCall = (expr: ts.Expression): boolean => {
    const unwrapped = unwrapExpression(expr)
    const inner = ts.isAwaitExpression(unwrapped) ? unwrapExpression(unwrapped.expression) : unwrapped
    return ts.isCallExpression(inner)
      && ts.isIdentifier(inner.expression)
      && inner.expression.text === 'getAuthFromRequest'
  }

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const bindings = node.importClause?.namedBindings
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const imported = (el.propertyName ?? el.name).text
          if (imported === 'getAuthFromRequest') importsGetAuth = true
          if (imported === 'resolveActiveOrganizationId') importsResolveActive = true
          if (SCOPE_RESOLVER_IMPORTS.has(imported)) importsScopeResolver = true
        }
      }
    }

    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name) && isGetAuthCall(node.initializer)) {
        authVars.add(node.name.text)
      } else if (ts.isObjectBindingPattern(node.name)) {
        let target = unwrapExpression(node.initializer)
        if (ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
          target = unwrapExpression(target.left)
        }
        const fromAuth = (ts.isIdentifier(target) && authVars.has(target.text)) || isGetAuthCall(target)
        if (fromAuth) {
          for (const el of node.name.elements) {
            const prop = el.propertyName && ts.isIdentifier(el.propertyName)
              ? el.propertyName.text
              : ts.isIdentifier(el.name)
                ? el.name.text
                : null
            if (prop === 'orgId') {
              const line = sourceFile.getLineAndCharacterOfPosition(el.getStart(sourceFile)).line + 1
              usages.push(`destructured orgId:${line}`)
            }
          }
        }
      }
    }

    if (ts.isPropertyAccessExpression(node) && node.name.text === 'orgId') {
      const expr = unwrapExpression(node.expression)
      if (ts.isIdentifier(expr) && authVars.has(expr.text)) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
        usages.push(`${expr.text}.orgId:${line}`)
      }
    }

    if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'resolveActiveOrganizationId'
    ) {
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
      usages.push(`resolveActiveOrganizationId:${line}`)
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile)

  const inspectsStaffAuth = importsGetAuth || importsResolveActive || file.endsWith('/admin-context.ts')
  if (!inspectsStaffAuth || usages.length === 0) return null
  return { file, usages, importsScopeResolver }
}

function readExemptions(): Record<string, string> {
  const parsed: unknown = JSON.parse(readFileSync(EXEMPTIONS_PATH, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('[internal] route-auth-org-id-coverage exemptions must be a JSON object')
  }
  return parsed as Record<string, string>
}

function collectApiFiles(): string[] {
  const paths = globSync(
    ['{apps,packages}/*/src/modules/*/api/**/*.{ts,tsx}'],
    {
      cwd: repoRoot,
      exclude: [
        '**/__tests__/**',
        '**/__integration__/**',
        '**/__fixtures__/**',
        '**/*.test.*',
        '**/*.spec.*',
        '**/node_modules/**',
        '**/dist/**',
        '**/.mercato/**',
      ],
    },
  )
  return paths.map((file) => file.split(sep).join('/')).sort()
}

describe('route auth.orgId static coverage guard (#13899)', () => {
  describe('AST detector self-tests', () => {
    it('flags a new route reading auth.orgId directly', () => {
      const source = `
        import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
        export async function POST(req: Request) {
          const auth = await getAuthFromRequest(req)
          const organizationId = auth?.orgId
          return Response.json({ organizationId })
        }
      `
      const finding = findDirectAuthOrgIdUsages('packages/core/src/modules/demo/api/items/route.ts', source)
      expect(finding).not.toBeNull()
      expect(finding?.importsScopeResolver).toBe(false)
      expect(finding?.usages.length).toBeGreaterThan(0)
    })

    it('flags aliased getAuthFromRequest variables and destructured orgId', () => {
      const aliased = `
        import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
        export async function GET(req: Request) {
          const session = await getAuthFromRequest(req)
          return Response.json({ orgId: session?.orgId ?? null })
        }
      `
      const destructured = `
        import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
        export async function GET(req: Request) {
          const { orgId } = (await getAuthFromRequest(req)) ?? {}
          return Response.json({ orgId })
        }
      `
      const destructuredFromVar = `
        import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
        export async function GET(req: Request) {
          const auth = await getAuthFromRequest(req)
          const { orgId } = auth!
          return Response.json({ orgId })
        }
      `
      expect(findDirectAuthOrgIdUsages('packages/core/src/modules/demo/api/a/route.ts', aliased)).not.toBeNull()
      expect(findDirectAuthOrgIdUsages('packages/core/src/modules/demo/api/b/route.ts', destructured)).not.toBeNull()
      expect(findDirectAuthOrgIdUsages('packages/core/src/modules/demo/api/c/route.ts', destructuredFromVar)).not.toBeNull()
    })

    it('flags routes calling resolveActiveOrganizationId(auth) without a scope resolver', () => {
      const source = `
        import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
        import { resolveActiveOrganizationId } from '@open-mercato/shared/lib/auth/organizationScope'
        export async function GET(req: Request) {
          const auth = await getAuthFromRequest(req)
          const organizationId = resolveActiveOrganizationId(auth)
          return Response.json({ organizationId })
        }
      `
      const finding = findDirectAuthOrgIdUsages('packages/core/src/modules/demo/api/status/route.ts', source)
      expect(finding).not.toBeNull()
      expect(finding?.importsScopeResolver).toBe(false)
    })

    it('flags an admin-context helper reading auth.orgId directly', () => {
      const source = `
        import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
        export function buildScope(auth: AuthContext) {
          return { organizationId: auth.orgId ?? null }
        }
      `
      const finding = findDirectAuthOrgIdUsages('packages/enterprise/src/modules/sso/api/admin-context.ts', source)
      expect(finding).not.toBeNull()
    })

    it('accepts routes using resolveAuthorizedOrganizationIdForRequest without reading auth.orgId', () => {
      const source = `
        import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
        import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
        export async function POST(req: Request) {
          const auth = await getAuthFromRequest(req)
          const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
          return Response.json({ organizationId })
        }
      `
      expect(findDirectAuthOrgIdUsages('packages/core/src/modules/demo/api/items/route.ts', source)).toBeNull()
    })

    it('ignores customer portal routes using only getCustomerAuthFromRequest', () => {
      const source = `
        import { getCustomerAuthFromRequest } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
        export async function GET(req: Request) {
          const auth = await getCustomerAuthFromRequest(req)
          return Response.json({ orgId: auth?.orgId })
        }
      `
      expect(findDirectAuthOrgIdUsages('packages/core/src/modules/forms/api/form-submissions/route.ts', source)).toBeNull()
    })
  })

  describe('repository-wide enforcement', () => {
    const apiFiles = collectApiFiles()
    const allFindings = apiFiles
      .map((file) => findDirectAuthOrgIdUsages(file, readFileSync(join(repoRoot, file), 'utf8')))
      .filter((finding): finding is AuthOrgIdFinding => finding !== null)
    const bareOffenders = allFindings.filter((finding) => !finding.importsScopeResolver).map((finding) => finding.file)
    const exemptions = readExemptions()

    it('scans the repository API surface including hardened modules', () => {
      expect(apiFiles).toContain('packages/core/src/modules/forms/api/submissions/[submissionId]/anonymize/route.ts')
      expect(apiFiles).toContain('packages/enterprise/src/modules/sso/api/admin-context.ts')
      expect(apiFiles).toContain('packages/core/src/modules/currencies/api/currencies/options/route.ts')
    })

    it('forbids any direct auth.orgId or resolveActiveOrganizationId usage in hardened #13899 modules', () => {
      const hardenedViolations = allFindings
        .filter((finding) =>
          HARDENED_API_PREFIXES.some((prefix) => finding.file.startsWith(prefix))
          && !TRACKED_IN_SIBLING_ISSUE.has(finding.file),
        )
        .map((finding) => `${finding.file} (${finding.usages.join(', ')})`)
      expect(hardenedViolations).toEqual([])
    })

    it('forbids exemptions inside hardened #13899 modules', () => {
      const hardenedExemptions = Object.keys(exemptions).filter((file) =>
        HARDENED_API_PREFIXES.some((prefix) => file.startsWith(prefix)),
      )
      expect(hardenedExemptions).toEqual([])
    })

    it('requires every exemption to carry a non-empty reason', () => {
      const missingReasons = Object.entries(exemptions)
        .filter(([, reason]) => typeof reason !== 'string' || reason.trim().length === 0)
        .map(([file]) => file)
      expect(missingReasons).toEqual([])
    })

    it('rejects any new unexempted route reading auth.orgId directly without an authorized scope resolver', () => {
      const unexempted = bareOffenders.filter((file) => !(file in exemptions))
      expect(unexempted).toEqual([])
    })

    it('does not keep stale exemptions once a route is migrated', () => {
      const bareSet = new Set(bareOffenders)
      const stale = Object.keys(exemptions).filter((file) => !bareSet.has(file))
      expect(stale).toEqual([])
    })
  })
})

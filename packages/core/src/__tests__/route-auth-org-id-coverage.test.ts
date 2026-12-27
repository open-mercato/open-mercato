import { globSync, readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import ts from 'typescript-js'

const repoRoot = resolve(__dirname, '../../../..')
const EXEMPTIONS_PATH = resolve(__dirname, 'route-auth-org-id-coverage.exemptions.json')

/**
 * Modules hardened under issue #13899. Every staff API route and admin-context helper
 * under these paths MUST resolve organization scope through an authorized resolver
 * (`resolveAuthorizedOrganizationIdForRequest`, `resolveOrganizationScopeForRequest`,
 * or `organizationScopeService`) rather than reading `auth.orgId`,
 * `resolveActiveOrganizationId(auth)`, or `resolveOrganizationScopeFilter(scope, auth)` directly.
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

const HARDENED_SCOPE_HELPER_FILES = [
  'packages/core/src/modules/currencies/lib/fetchScope.ts',
  'packages/tillio/src/modules/tillio/lib/request-scope.ts',
] as const

const TRACKED_IN_SIBLING_ISSUE = new Set([
  'packages/core/src/modules/forms/api/helpers.ts',
])

const STAFF_AUTH_IMPORTS = new Set([
  'getAuthFromRequest',
  'getAuthFromCookies',
  'resolveRequestAuth',
  'resolveSsoAdminContext',
  'resolveSsoAdminConfigContext',
  'requireAdminContext',
])

const SCOPE_RESOLVER_IMPORTS = new Set([
  'resolveAuthorizedOrganizationIdForRequest',
  'resolveOrganizationScopeForRequest',
  'organizationScopeService',
  'getAiRequestAuth',
  'requireAdminContext',
  'makeCrudRoute',
])

type AuthOrgIdFinding = {
  file: string
  usages: string[]
  importsScopeResolver: boolean
  usesScopeFilterFallback: boolean
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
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

function readStaticStringKey(expr: ts.Expression): string | null {
  const unwrapped = unwrapExpression(expr)
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text
  }
  return null
}

function findDirectAuthOrgIdUsages(file: string, source: string): AuthOrgIdFinding | null {
  if (!/orgId|resolveActiveOrganizationId|resolveOrganizationScopeFilter/.test(source)) return null
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  let importsCustomerAuth = false
  let importsStaffAuth = false
  let importsResolveActive = false
  let importsScopeResolver = false
  let hasStaffRequireAuthMetadata = false
  let usesScopeFilterFallback = false

  const getAuthLocalNames = new Set<string>(['getAuthFromRequest', 'getAuthFromCookies', 'resolveRequestAuth'])
  const resolveActiveLocalNames = new Set<string>(['resolveActiveOrganizationId'])
  const scopeFilterLocalNames = new Set<string>(['resolveOrganizationScopeFilter'])
  const authVars = new Set<string>(['auth'])
  const usages: string[] = []

  const isGetAuthCall = (expr: ts.Expression): boolean => {
    const unwrapped = unwrapExpression(expr)
    const inner = ts.isAwaitExpression(unwrapped) ? unwrapExpression(unwrapped.expression) : unwrapped
    return ts.isCallExpression(inner)
      && ts.isIdentifier(inner.expression)
      && getAuthLocalNames.has(inner.expression.text)
  }

  const isAuthReceiver = (expr: ts.Expression): string | null => {
    const unwrapped = unwrapExpression(expr)
    if (ts.isIdentifier(unwrapped) && authVars.has(unwrapped.text)) {
      return unwrapped.text
    }
    if (ts.isPropertyAccessExpression(unwrapped) && unwrapped.name.text === 'auth') {
      return `${unwrapped.expression.getText(sourceFile)}.auth`
    }
    if (isGetAuthCall(unwrapped)) {
      return 'getAuthFromRequest()'
    }
    return null
  }

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const importIsTypeOnly = Boolean(node.importClause?.isTypeOnly)
      const bindings = node.importClause?.namedBindings
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const imported = (el.propertyName ?? el.name).text
          const local = el.name.text
          const elementIsTypeOnly = importIsTypeOnly || el.isTypeOnly

          if (imported === 'getCustomerAuthFromRequest' || imported === 'requireCustomerAuth') importsCustomerAuth = true
          if (STAFF_AUTH_IMPORTS.has(imported) || imported === 'AuthContext') importsStaffAuth = true
          if (!elementIsTypeOnly) {
            if (imported === 'getAuthFromRequest' || imported === 'getAuthFromCookies' || imported === 'resolveRequestAuth') {
              getAuthLocalNames.add(local)
            }
            if (imported === 'resolveActiveOrganizationId') {
              importsResolveActive = true
              resolveActiveLocalNames.add(local)
            }
            if (imported === 'resolveOrganizationScopeFilter') {
              scopeFilterLocalNames.add(local)
            }
            if (SCOPE_RESOLVER_IMPORTS.has(imported)) {
              importsScopeResolver = true
            }
          }
        }
      }
    }

    if (
      ts.isPropertyAssignment(node)
      && ts.isIdentifier(node.name)
      && node.name.text === 'requireAuth'
      && node.initializer.kind === ts.SyntaxKind.TrueKeyword
    ) {
      hasStaffRequireAuthMetadata = true
    }

    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name) && isGetAuthCall(node.initializer)) {
        authVars.add(node.name.text)
      } else if (ts.isObjectBindingPattern(node.name)) {
        let target = unwrapExpression(node.initializer)
        if (
          ts.isBinaryExpression(target)
          && (
            target.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
            || target.operatorToken.kind === ts.SyntaxKind.BarBarToken
          )
        ) {
          target = unwrapExpression(target.left)
        }
        const receiver = isAuthReceiver(target)
        if (receiver) {
          for (const el of node.name.elements) {
            const prop = el.propertyName
              ? (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName)
                  ? el.propertyName.text
                  : null)
              : ts.isIdentifier(el.name)
                ? el.name.text
                : null
            if (prop === 'orgId') {
              const line = sourceFile.getLineAndCharacterOfPosition(el.getStart(sourceFile)).line + 1
              usages.push(`destructured orgId (${receiver}):${line}`)
            }
          }
        }
      }
    }

    if (ts.isPropertyAccessExpression(node) && node.name.text === 'orgId') {
      const receiver = isAuthReceiver(node.expression)
      if (receiver) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
        usages.push(`${receiver}.orgId:${line}`)
      }
    }

    if (ts.isElementAccessExpression(node) && node.argumentExpression) {
      if (readStaticStringKey(node.argumentExpression) === 'orgId') {
        const receiver = isAuthReceiver(node.expression)
        if (receiver) {
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
          usages.push(`${receiver}['orgId']:${line}`)
        }
      }
    }

    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      if (resolveActiveLocalNames.has(node.expression.text)) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
        usages.push(`resolveActiveOrganizationId:${line}`)
      }
      if (scopeFilterLocalNames.has(node.expression.text)) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
        usesScopeFilterFallback = true
        usages.push(`resolveOrganizationScopeFilter:${line}`)
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile)

  if (importsCustomerAuth && !importsResolveActive) {
    return null
  }
  if (file.includes('/api/portal/') && !importsResolveActive) {
    return null
  }
  const inspectsStaffAuth =
    importsStaffAuth
    || importsResolveActive
    || hasStaffRequireAuthMetadata
    || file.endsWith('/admin-context.ts')
    || HARDENED_API_PREFIXES.some((prefix) => file.startsWith(prefix))
    || HARDENED_SCOPE_HELPER_FILES.includes(file as (typeof HARDENED_SCOPE_HELPER_FILES)[number])
  if (!inspectsStaffAuth || usages.length === 0) return null
  return { file, usages, importsScopeResolver, usesScopeFilterFallback }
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
  const normalized = new Set(paths.map((file) => file.split(sep).join('/')))
  for (const helperFile of HARDENED_SCOPE_HELPER_FILES) {
    normalized.add(helperFile)
  }
  return Array.from(normalized).sort()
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

    it('flags aliased getAuthFromRequest variables, destructuring (?? and ||), and string keys', () => {
      const aliased = `
        import { getAuthFromRequest as loadAuth } from '@open-mercato/shared/lib/auth/server'
        export async function GET(req: Request) {
          const session = await loadAuth(req)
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
      const destructuredOr = `
        import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
        export async function GET(req: Request) {
          const auth = await getAuthFromRequest(req)
          const { 'orgId': id } = auth || {}
          return Response.json({ id })
        }
      `
      const inlineAwaited = `
        import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
        export async function GET(req: Request) {
          return Response.json({ orgId: (await getAuthFromRequest(req))?.orgId })
        }
      `
      const elementAccess = `
        import { getAuthFromCookies } from '@open-mercato/shared/lib/auth/server'
        export async function GET() {
          const auth = await getAuthFromCookies()
          return Response.json({ orgId: auth?.['orgId'] })
        }
      `
      expect(findDirectAuthOrgIdUsages('packages/core/src/modules/demo/api/a/route.ts', aliased)).not.toBeNull()
      expect(findDirectAuthOrgIdUsages('packages/core/src/modules/demo/api/b/route.ts', destructured)).not.toBeNull()
      expect(findDirectAuthOrgIdUsages('packages/core/src/modules/demo/api/c/route.ts', destructuredOr)).not.toBeNull()
      expect(findDirectAuthOrgIdUsages('packages/core/src/modules/demo/api/d/route.ts', inlineAwaited)).not.toBeNull()
      expect(findDirectAuthOrgIdUsages('packages/core/src/modules/demo/api/e/route.ts', elementAccess)).not.toBeNull()
    })

    it('flags wrapper-auth routes (e.g. business_rules) and ctx.auth.orgId access', () => {
      const wrapperRoute = `
        import { resolveRequestAuth } from '../scope'
        export async function POST(req: Request) {
          const auth = await resolveRequestAuth(req)
          return Response.json({ orgId: auth?.orgId })
        }
      `
      const crudHandler = `
        export const metadata = { POST: { requireAuth: true } }
        export function mapInput({ ctx }: { ctx: { auth?: { orgId?: string | null } } }) {
          return { organizationId: ctx.auth?.orgId ?? null }
        }
      `
      expect(
        findDirectAuthOrgIdUsages('packages/core/src/modules/business_rules/api/rules/route.ts', wrapperRoute),
      ).not.toBeNull()
      expect(
        findDirectAuthOrgIdUsages('packages/core/src/modules/demo/api/crud/route.ts', crudHandler),
      ).not.toBeNull()
    })

    it('flags aliased resolveActiveOrganizationId and ignores type-only scope-resolver imports', () => {
      const source = `
        import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
        import type { OrganizationScopeService } from '@open-mercato/shared/lib/auth/principal-service'
        import { resolveActiveOrganizationId as getOrg } from '@open-mercato/shared/lib/auth/organizationScope'
        export type Unused = OrganizationScopeService
        export async function GET(req: Request) {
          const auth = await getAuthFromRequest(req)
          return Response.json({ organizationId: getOrg(auth) })
        }
      `
      const finding = findDirectAuthOrgIdUsages('packages/core/src/modules/demo/api/status/route.ts', source)
      expect(finding).not.toBeNull()
      expect(finding?.importsScopeResolver).toBe(false)
    })

    it('flags resolveOrganizationScopeFilter fallback in hardened modules', () => {
      const source = `
        import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
        import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
        import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
        export async function GET(req: Request) {
          const auth = await getAuthFromRequest(req)
          const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
          const { rbacOrganizationId } = resolveOrganizationScopeFilter(scope, auth)
          return Response.json({ rbacOrganizationId })
        }
      `
      const finding = findDirectAuthOrgIdUsages('packages/core/src/modules/query_index/api/status.ts', source)
      expect(finding).not.toBeNull()
      expect(finding?.usesScopeFilterFallback).toBe(true)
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
    const bareOffenders = allFindings
      .filter((finding) => !finding.importsScopeResolver && !finding.usesScopeFilterFallback)
      .map((finding) => finding.file)
    const exemptions = readExemptions()

    it('scans the repository API surface including hardened modules and scope helpers', () => {
      expect(apiFiles).toContain('packages/core/src/modules/forms/api/submissions/[submissionId]/anonymize/route.ts')
      expect(apiFiles).toContain('packages/enterprise/src/modules/sso/api/admin-context.ts')
      expect(apiFiles).toContain('packages/core/src/modules/currencies/api/currencies/options/route.ts')
      expect(apiFiles).toContain('packages/core/src/modules/currencies/lib/fetchScope.ts')
    })

    it('forbids any direct auth.orgId, resolveActiveOrganizationId, or resolveOrganizationScopeFilter usage in hardened #13899 modules', () => {
      const hardenedViolations = allFindings
        .filter((finding) =>
          (
            HARDENED_API_PREFIXES.some((prefix) => finding.file.startsWith(prefix))
            || HARDENED_SCOPE_HELPER_FILES.includes(finding.file as (typeof HARDENED_SCOPE_HELPER_FILES)[number])
          )
          && !TRACKED_IN_SIBLING_ISSUE.has(finding.file),
        )
        .map((finding) => `${finding.file} (${finding.usages.join(', ')})`)
      expect(hardenedViolations).toEqual([])
    })

    it('forbids exemptions inside hardened #13899 modules', () => {
      const hardenedExemptions = Object.keys(exemptions).filter((file) =>
        HARDENED_API_PREFIXES.some((prefix) => file.startsWith(prefix))
        || HARDENED_SCOPE_HELPER_FILES.includes(file as (typeof HARDENED_SCOPE_HELPER_FILES)[number]),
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

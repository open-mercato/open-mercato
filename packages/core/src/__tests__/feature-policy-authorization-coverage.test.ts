import { readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import fg from 'fast-glob'
import { assertGuardAllowlist } from '../../../../scripts/lib/guard-allowlist.cjs'

const repoRoot = resolve(__dirname, '../../../..')

const serverRuntimeRoots = [
  'apps/mercato/src/app',
  'packages/create-app/template/src/app',
  'packages/core/src/modules',
  'packages/ai-assistant/src/modules',
  'packages/search/src/modules',
  'packages/enterprise/src/modules',
  'packages/webhooks/src/modules',
  'packages/cart/src/modules',
  'packages/promotions/src/modules',
  'packages/ecommerce/src/modules',
  'packages/customer-groups/src/modules',
  'packages/availability/src/modules',
  'packages/assisted-selling/src/modules',
]

const sharedAuthorizationRunners = [
  'packages/shared/src/lib/commands/command-interceptor-runner.ts',
  'packages/shared/src/lib/crud/interceptor-runner.ts',
  'packages/shared/src/lib/crud/mutation-guard-registry.ts',
  'packages/shared/src/lib/crud/enricher-runner.ts',
]

const realmService = { reason: 'Persistence-aware realm authorization entrypoint.' }
const grantComputation = { reason: 'Computes grantable or missing features from a proposed or resolved grant array.' }
const workflowFollowUp = {
  reason: 'Follow-up: evaluate authorizeFeatures for live decisions over resolved snapshots while preserving wildcard grants.',
  issue: '#12238',
}
const LOW_LEVEL_MATCHER_CEILING = 17
const lowLevelMatcherAllowlist: Record<string, { reason: string; issue?: string }> = {
  'packages/core/src/modules/auth/services/rbacService.ts': realmService,
  'packages/core/src/modules/customer_accounts/services/customerRbacService.ts': realmService,
  'packages/core/src/modules/auth/lib/grantChecks.ts': grantComputation,
  'packages/ai-assistant/src/modules/ai_assistant/lib/ai-api-operation-runner.ts': {
    reason: 'Static tool-route contract validation.',
  },
  'packages/core/src/modules/customer_accounts/lib/customerRoleAclSync.ts': grantComputation,
  'packages/core/src/modules/auth/lib/moduleRoleFeatureLedger.ts': grantComputation,
  'packages/core/src/modules/workflows/lib/definition-grant.ts': grantComputation,
  'packages/core/src/modules/workflows/api/grantable-features/route.ts': grantComputation,
  'packages/core/src/modules/workflows/ai-tools/types.ts': grantComputation,
  'packages/core/src/modules/workflows/lib/flow-logic-warnings.ts': {
    reason: 'Authoring-time lint checks the grants of a workflow definition.',
  },
  'packages/enterprise/src/modules/agent_orchestrator/lib/identity/toolAclGrantIntersection.ts': {
    reason: 'Intersects resolved grants. Tool decisions stay in resolveEffectiveToolAcl.ts and authorizeFeatures.',
  },
  'packages/core/src/modules/workflows/lib/task-visibility.ts': workflowFollowUp,
  'packages/core/src/modules/workflows/lib/task-visibility-request.ts': workflowFollowUp,
  'packages/core/src/modules/workflows/lib/work-inbox/provider.ts': workflowFollowUp,
  'packages/core/src/modules/workflows/lib/activity-executor.ts': workflowFollowUp,
  'packages/enterprise/src/modules/access_scopes/lib/resolution.ts': {
    reason: 'Decides which loaded scope grant covers a feature. The live subject decision stays in enterpriseRbacService.ts.',
  },
  'packages/enterprise/src/modules/access_scopes/lib/grantAssembly.ts': {
    reason: 'Assembles per-feature grant sets from loaded scope grants. Live decisions go through enterpriseRbacService.ts.',
  },
}

function isTestFile(path: string): boolean {
  return path.includes('/__tests__/')
    || path.endsWith('.test.ts')
    || path.endsWith('.test.tsx')
    || path.endsWith('.spec.ts')
    || path.endsWith('.spec.tsx')
}

function skipLeadingWhitespaceAndComments(source: string): number {
  let offset = 0

  while (offset < source.length) {
    while (offset < source.length && source[offset].trim() === '') offset += 1

    if (source.startsWith('//', offset)) {
      const newline = source.indexOf('\n', offset + 2)
      offset = newline === -1 ? source.length : newline + 1
      continue
    }

    if (source.startsWith('/*', offset)) {
      const commentEnd = source.indexOf('*/', offset + 2)
      offset = commentEnd === -1 ? source.length : commentEnd + 2
      continue
    }

    break
  }

  return offset
}

function isBrowserFile(path: string, source: string): boolean {
  const directiveOffset = skipLeadingWhitespaceAndComments(source)
  const startsWithClientDirective = source.startsWith("'use client'", directiveOffset)
    || source.startsWith('"use client"', directiveOffset)
  return startsWithClientDirective
    || path.includes('/components/')
    || path.includes('/widgets/injection/')
    || path.endsWith('.client.ts')
    || path.endsWith('.client.tsx')
}

describe('server feature-policy authorization coverage', () => {
  it('keeps low-level matcher exemptions within their ceiling and tracks follow-ups', () => {
    assertGuardAllowlist('lowLevelMatcherAllowlist', LOW_LEVEL_MATCHER_CEILING, Object.entries(lowLevelMatcherAllowlist))
  })

  it('does not authorize live subjects with low-level ACL matchers', async () => {
    const files = await fg(
      [
        ...serverRuntimeRoots.map((root) => `${root}/**/*.{ts,tsx}`),
        ...sharedAuthorizationRunners,
      ],
      { cwd: repoRoot, absolute: true },
    )
    const violations: string[] = []
    const scannedPaths = files.map((file) => relative(repoRoot, file).replaceAll('\\', '/'))
    const rootsWithoutFiles = serverRuntimeRoots.filter((root) => !scannedPaths.some((path) => path.startsWith(`${root}/`)))
    expect(rootsWithoutFiles).toEqual([])

    for (const file of files) {
      const path = relative(repoRoot, file).replaceAll('\\', '/')
      if (isTestFile(path)) continue

      const source = readFileSync(file, 'utf8')
      if (isBrowserFile(path, source) || Object.hasOwn(lowLevelMatcherAllowlist, path)) continue

      const importsLowLevelMatcher = /@open-mercato\/shared\/security\/features/.test(source)
        || /(?:lib\/auth\/featureMatch|customer_accounts\/lib\/featureMatch)/.test(source)
      const matchesLoadedAclDirectly = /\bloadAcl\s*\(/.test(source) && (
        /\b(?:hasFeature|hasAllFeatures|matchFeature)\s*\(/.test(source)
        || /\.features\s*\.includes\s*\(/.test(source)
      )
      const locallyOrdersAdminAndGrants = /\bisSuperAdmin\b/.test(source)
        && (
          /\.features\s*\.includes\s*\(/.test(source)
          || /\b(?:userFeatures|grantedFeatures|resolvedFeatures|authFeatures)\s*\.(?:includes|some|every)\s*\(/.test(source)
        )

      if (importsLowLevelMatcher || matchesLoadedAclDirectly || locallyOrdersAdminAndGrants) {
        violations.push(path)
      }
    }

    expect(violations).toEqual([])
  })
})

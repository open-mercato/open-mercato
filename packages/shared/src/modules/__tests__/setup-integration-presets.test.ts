import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it, jest } from '@jest/globals'
import {
  INTEGRATION_PRESET_TENANTS_ENV,
  parseIntegrationPresetTenantIds,
  runModuleIntegrationPresets,
  shouldApplyIntegrationEnvPresets,
  type InitSetupContext,
  type ModuleWithSetup,
} from '../setup'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function makeContext(overrides: Partial<InitSetupContext> = {}): InitSetupContext {
  return {
    em: {} as never,
    container: {} as never,
    tenantId: TENANT_A,
    organizationId: ORG_A,
    ...overrides,
  }
}

describe('parseIntegrationPresetTenantIds', () => {
  it('returns an empty set when the env variable is unset or blank', () => {
    expect(parseIntegrationPresetTenantIds({}).size).toBe(0)
    expect(parseIntegrationPresetTenantIds({ [INTEGRATION_PRESET_TENANTS_ENV]: '   ' }).size).toBe(0)
  })

  it('normalizes comma-separated tenant ids and ignores wildcard entries', () => {
    const ids = parseIntegrationPresetTenantIds({
      [INTEGRATION_PRESET_TENANTS_ENV]: ` ${TENANT_A.toUpperCase()} , *, , ${TENANT_B} `,
    })
    expect(Array.from(ids)).toEqual([TENANT_A, TENANT_B])
    expect(ids.has('*')).toBe(false)
  })
})

describe('shouldApplyIntegrationEnvPresets', () => {
  it('allows the tenant created by initialize even without OM_INTEGRATION_PRESET_TENANTS, but rejects blank or wildcard tenant ids', () => {
    expect(shouldApplyIntegrationEnvPresets({ tenantId: TENANT_A, creationSource: 'initialize' }, {})).toBe(true)
    expect(shouldApplyIntegrationEnvPresets({ tenantId: '', creationSource: 'initialize' }, {})).toBe(false)
    expect(shouldApplyIntegrationEnvPresets({ tenantId: '   ', creationSource: 'initialize' }, {})).toBe(false)
    expect(shouldApplyIntegrationEnvPresets({ tenantId: '*', creationSource: 'initialize' }, {})).toBe(false)
  })

  it('never allows self-service onboarding tenants, even when OM_INTEGRATION_PRESET_TENANTS is set', () => {
    expect(shouldApplyIntegrationEnvPresets({ tenantId: TENANT_A, creationSource: 'self-service' }, {})).toBe(false)
    expect(
      shouldApplyIntegrationEnvPresets(
        { tenantId: TENANT_A, creationSource: 'self-service' },
        { [INTEGRATION_PRESET_TENANTS_ENV]: TENANT_A },
      ),
    ).toBe(false)
    expect(
      shouldApplyIntegrationEnvPresets(
        { tenantId: TENANT_A, creationSource: 'self-service' },
        { [INTEGRATION_PRESET_TENANTS_ENV]: '*' },
      ),
    ).toBe(false)
  })

  it('allows seed-defaults and unspecified callers only for explicitly listed tenant ids', () => {
    const env = { [INTEGRATION_PRESET_TENANTS_ENV]: `${TENANT_A.toUpperCase()}, *` }

    expect(shouldApplyIntegrationEnvPresets({ tenantId: TENANT_A, creationSource: 'seed-defaults' }, {})).toBe(false)
    expect(shouldApplyIntegrationEnvPresets({ tenantId: TENANT_A, creationSource: 'seed-defaults' }, env)).toBe(true)
    expect(shouldApplyIntegrationEnvPresets({ tenantId: TENANT_B, creationSource: 'seed-defaults' }, env)).toBe(false)

    expect(shouldApplyIntegrationEnvPresets({ tenantId: TENANT_A }, {})).toBe(false)
    expect(shouldApplyIntegrationEnvPresets({ tenantId: TENANT_A }, env)).toBe(true)
    expect(shouldApplyIntegrationEnvPresets({ tenantId: '*' }, { [INTEGRATION_PRESET_TENANTS_ENV]: '*' })).toBe(false)
  })
})

describe('runModuleIntegrationPresets', () => {
  it('skips every module preset hook when the tenant is ineligible', async () => {
    const shopifyPreset = jest.fn(async () => undefined)
    const stripePreset = jest.fn(async () => undefined)
    const invoke = jest.fn(async () => undefined)
    const modules: ModuleWithSetup[] = [
      { id: 'sync_shopify', setup: { applyIntegrationPresets: shopifyPreset } },
      { id: 'gateway_stripe', setup: { applyIntegrationPresets: stripePreset } },
    ]

    const result = await runModuleIntegrationPresets({
      modules,
      context: makeContext({ creationSource: 'self-service' }),
      env: { [INTEGRATION_PRESET_TENANTS_ENV]: TENANT_A },
      invoke,
    })

    expect(result).toEqual({ applied: false, executedModules: [] })
    expect(invoke).not.toHaveBeenCalled()
    expect(shopifyPreset).not.toHaveBeenCalled()
    expect(stripePreset).not.toHaveBeenCalled()
  })

  it('executes preset hooks in module order for initialize and allowlisted tenants', async () => {
    const callOrder: string[] = []
    const modules: ModuleWithSetup[] = [
      { id: 'plain_module', setup: { seedDefaults: async () => undefined } },
      {
        id: 'sync_shopify',
        setup: {
          applyIntegrationPresets: async (ctx) => {
            callOrder.push(`sync_shopify:${ctx.creationSource}`)
          },
        },
      },
      {
        id: 'gateway_stripe',
        setup: {
          applyIntegrationPresets: async (ctx) => {
            callOrder.push(`gateway_stripe:${ctx.creationSource}`)
          },
        },
      },
    ]

    const initResult = await runModuleIntegrationPresets({
      modules,
      context: makeContext({ creationSource: 'initialize' }),
      env: {},
    })
    expect(initResult).toEqual({ applied: true, executedModules: ['sync_shopify', 'gateway_stripe'] })

    const allowlistedResult = await runModuleIntegrationPresets({
      modules,
      context: makeContext({ tenantId: TENANT_B, creationSource: 'seed-defaults' }),
      env: { [INTEGRATION_PRESET_TENANTS_ENV]: TENANT_B },
    })
    expect(allowlistedResult).toEqual({ applied: true, executedModules: ['sync_shopify', 'gateway_stripe'] })

    expect(callOrder).toEqual([
      'sync_shopify:initialize',
      'gateway_stripe:initialize',
      'sync_shopify:seed-defaults',
      'gateway_stripe:seed-defaults',
    ])
  })
})

describe('monorepo provider setup.ts preset isolation guard', () => {
  const repoRoot = path.resolve(__dirname, '../../../../..')
  const moduleRoots = [path.join(repoRoot, 'packages'), path.join(repoRoot, 'apps')]
  const expectedPresetModules = [
    'packages/carrier-inpost/src/modules/carrier_inpost/setup.ts',
    'packages/channel-discord/src/modules/channel_discord/setup.ts',
    'packages/channel-resend/src/modules/channel_resend/setup.ts',
    'packages/channel-ses/src/modules/channel_ses/setup.ts',
    'packages/channel-smtp/src/modules/channel_smtp/setup.ts',
    'packages/enterprise-elevenlabs/src/modules/elevenlabs/setup.ts',
    'packages/gateway-autopay/src/modules/gateway_autopay/setup.ts',
    'packages/gateway-stripe/src/modules/gateway_stripe/setup.ts',
    'packages/gateway-tpay/src/modules/gateway_tpay/setup.ts',
    'packages/gus-regon/src/modules/gus_regon/setup.ts',
    'packages/storage-s3/src/modules/storage_s3/setup.ts',
    'packages/sync-akeneo/src/modules/sync_akeneo/setup.ts',
    'packages/sync-shopify/src/modules/sync_shopify/setup.ts',
    'packages/tillio/src/modules/tillio/setup.ts',
  ]
  const ENV_PRESET_CALL_RE = /^apply[A-Za-z0-9]+EnvPreset$/

  function listModuleSetupFiles(): string[] {
    const found: string[] = []
    for (const rootDir of moduleRoots) {
      if (!fs.existsSync(rootDir)) continue
      for (const workspaceEntry of fs.readdirSync(rootDir, { withFileTypes: true })) {
        if (!workspaceEntry.isDirectory()) continue
        const modulesDir = path.join(rootDir, workspaceEntry.name, 'src', 'modules')
        if (!fs.existsSync(modulesDir)) continue
        for (const modEntry of fs.readdirSync(modulesDir, { withFileTypes: true })) {
          if (!modEntry.isDirectory()) continue
          const setupPath = path.join(modulesDir, modEntry.name, 'setup.ts')
          if (fs.existsSync(setupPath)) {
            found.push(path.relative(repoRoot, setupPath).split(path.sep).join('/'))
          }
        }
      }
    }
    return found.sort()
  }

  function unwrapExpression(expr: ts.Expression): ts.Expression {
    let current = expr
    while (
      ts.isParenthesizedExpression(current)
      || ts.isAsExpression(current)
      || ts.isSatisfiesExpression(current)
    ) {
      current = current.expression
    }
    return current
  }

  function collectPresetCalls(node: ts.Node): string[] {
    const calls: string[] = []
    const visit = (current: ts.Node) => {
      if (ts.isCallExpression(current)) {
        const expr = current.expression
        const calleeName = ts.isIdentifier(expr)
          ? expr.text
          : ts.isPropertyAccessExpression(expr)
            ? expr.name.text
            : null
        if (calleeName && ENV_PRESET_CALL_RE.test(calleeName)) {
          calls.push(calleeName)
        }
      }
      ts.forEachChild(current, visit)
    }
    visit(node)
    return calls
  }

  function findSetupObjectLiteral(sourceFile: ts.SourceFile): ts.ObjectLiteralExpression | null {
    for (const stmt of sourceFile.statements) {
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === 'setup' && decl.initializer) {
            const unwrapped = unwrapExpression(decl.initializer)
            if (ts.isObjectLiteralExpression(unwrapped)) return unwrapped
          }
        }
      }
      if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
        const unwrapped = unwrapExpression(stmt.expression)
        if (ts.isObjectLiteralExpression(unwrapped)) return unwrapped
      }
    }
    return null
  }

  function getPropertyName(prop: ts.ObjectLiteralElementLike): string | null {
    if (!prop.name) return null
    if (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) return prop.name.text
    return null
  }

  it('keeps every env-preset provider wired through applyIntegrationPresets rather than onTenantCreated or seedDefaults', () => {
    const setupFiles = listModuleSetupFiles()
    const presetConsumers: string[] = []

    for (const relPath of setupFiles) {
      const fullPath = path.join(repoRoot, relPath)
      const content = fs.readFileSync(fullPath, 'utf8')
      const sourceFile = ts.createSourceFile(fullPath, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
      const allPresetCalls = collectPresetCalls(sourceFile)
      if (allPresetCalls.length === 0) continue

      presetConsumers.push(relPath)

      const setupObj = findSetupObjectLiteral(sourceFile)
      expect(setupObj).not.toBeNull()
      if (!setupObj) continue

      let presetHookNode: ts.ObjectLiteralElementLike | null = null
      const nonPresetHookNodes: Array<{ name: string; node: ts.ObjectLiteralElementLike }> = []

      for (const prop of setupObj.properties) {
        const propName = getPropertyName(prop)
        if (propName === 'applyIntegrationPresets') {
          presetHookNode = prop
        } else if (propName) {
          nonPresetHookNodes.push({ name: propName, node: prop })
        }
      }

      expect(presetHookNode).not.toBeNull()
      if (presetHookNode) {
        expect(collectPresetCalls(presetHookNode).length).toBeGreaterThan(0)
      }

      for (const { name, node } of nonPresetHookNodes) {
        expect({ relPath, hook: name, calls: collectPresetCalls(node) }).toEqual({
          relPath,
          hook: name,
          calls: [],
        })
      }
    }

    expect(presetConsumers).toEqual(expectedPresetModules)
  })
})

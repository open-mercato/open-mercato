import fs from 'node:fs'
import path from 'node:path'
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
  it('allows the tenant created by initialize even without OM_INTEGRATION_PRESET_TENANTS', () => {
    expect(shouldApplyIntegrationEnvPresets({ tenantId: TENANT_A, creationSource: 'initialize' }, {})).toBe(true)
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

  it('allows seed-defaults, cli, and unspecified callers only for explicitly listed tenant ids', () => {
    const env = { [INTEGRATION_PRESET_TENANTS_ENV]: `${TENANT_A.toUpperCase()}, *` }

    expect(shouldApplyIntegrationEnvPresets({ tenantId: TENANT_A, creationSource: 'seed-defaults' }, {})).toBe(false)
    expect(shouldApplyIntegrationEnvPresets({ tenantId: TENANT_A, creationSource: 'seed-defaults' }, env)).toBe(true)
    expect(shouldApplyIntegrationEnvPresets({ tenantId: TENANT_B, creationSource: 'seed-defaults' }, env)).toBe(false)

    expect(shouldApplyIntegrationEnvPresets({ tenantId: TENANT_A, creationSource: 'cli' }, {})).toBe(false)
    expect(shouldApplyIntegrationEnvPresets({ tenantId: TENANT_A, creationSource: 'cli' }, env)).toBe(true)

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
  const packagesDir = path.join(repoRoot, 'packages')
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

  function listModuleSetupFiles(): string[] {
    const found: string[] = []
    for (const pkgEntry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      if (!pkgEntry.isDirectory()) continue
      const modulesDir = path.join(packagesDir, pkgEntry.name, 'src', 'modules')
      if (!fs.existsSync(modulesDir)) continue
      for (const modEntry of fs.readdirSync(modulesDir, { withFileTypes: true })) {
        if (!modEntry.isDirectory()) continue
        const setupPath = path.join(modulesDir, modEntry.name, 'setup.ts')
        if (fs.existsSync(setupPath)) {
          found.push(path.relative(repoRoot, setupPath).split(path.sep).join('/'))
        }
      }
    }
    return found.sort()
  }

  it('keeps every env-preset provider wired through applyIntegrationPresets rather than onTenantCreated or seedDefaults', () => {
    const setupFiles = listModuleSetupFiles()
    const presetConsumers = setupFiles.filter((relPath) => {
      const content = fs.readFileSync(path.join(repoRoot, relPath), 'utf8')
      return /\bapply[A-Za-z0-9]+EnvPreset\s*\(/.test(content)
    })

    expect(presetConsumers).toEqual(expectedPresetModules)

    for (const relPath of presetConsumers) {
      const content = fs.readFileSync(path.join(repoRoot, relPath), 'utf8')
      expect(content).toMatch(/\bapplyIntegrationPresets\s*(?:\(|:)/)

      // Strip the applyIntegrationPresets hook body and assert no other hook invokes an env preset.
      const presetIdx = content.search(/\bapplyIntegrationPresets\s*(?:\(|:)/)
      const beforePreset = content.slice(0, presetIdx)
      const afterPresetHeader = content.slice(presetIdx)
      const nextHookOffset = afterPresetHeader.slice(1).search(/\n  (?:async )?(?:onTenantCreated|onOrganizationCreated|seedDefaults|seedExamples|defaultRoleFeatures|defaultCustomerRoleFeatures)\b/)
      const outsidePresetHook = nextHookOffset === -1
        ? beforePreset
        : `${beforePreset}\n${afterPresetHeader.slice(nextHookOffset + 1)}`

      expect(outsidePresetHook).not.toMatch(/\bapply[A-Za-z0-9]+EnvPreset\s*\(/)
    }
  })
})

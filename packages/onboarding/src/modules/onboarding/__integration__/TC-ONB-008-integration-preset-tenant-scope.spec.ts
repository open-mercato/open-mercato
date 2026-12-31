import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadEnv } from 'dotenv'
import { expect, test, type APIRequestContext } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import {
  INTEGRATION_PRESET_TENANTS_ENV,
  type InitSetupContext,
  type ModuleSetupConfig,
} from '@open-mercato/shared/modules/setup'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readOnboardingRequestId, waitForOnboardingVerificationLink } from '@open-mercato/core/helpers/integration/onboardingEmailFixture'
import { purgeOnboardingFixture } from './helpers/workspaceFixture'
import { pollOnboardingStatus } from './helpers/statusPolling'

export const integrationMeta = {
  dependsOnModules: ['onboarding', 'integrations', 'sync_shopify', 'gateway_stripe'],
  requiredEnvVars: ['SELF_SERVICE_ONBOARDING_ENABLED'],
  requiredAnyEnvVars: ['CONSENT_INTEGRITY_SECRET', 'AUTH_SECRET', 'NEXTAUTH_SECRET', 'JWT_SECRET'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const defaultAppDir = path.join(repoRoot, 'apps', 'mercato')
const APP_ROOT = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : defaultAppDir

if (!process.env.OM_TEST_APP_ROOT?.trim()) {
  loadEnv({ path: path.resolve(defaultAppDir, '.env') })
}

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const ONBOARDING_PASSWORD = 'PresetScopeTest123!'
const PREPARATION_DEADLINE_MS = 180_000
const STATUS_POLL_INTERVAL_MS = 3_000
const STATE_READ_INTERVAL_MS = 500
const PRESET_PROVIDER_IDS = [
  'sync_shopify',
  'sync_akeneo',
  'tillio',
  'tillio_environment',
  'tillio_operators',
  'carrier_inpost',
  'gateway_stripe',
  'gateway_autopay',
  'gateway_tpay',
  'storage_s3',
  'channel_smtp',
  'channel_ses',
  'channel_resend',
  'channel_discord',
  'gus_regon',
  'elevenlabs',
] as const
const SYSTEM_EMAIL_PROVIDER_KEYS = ['smtp', 'ses', 'resend'] as const

type ModuleLike = {
  id: string
  setup?: ModuleSetupConfig
}

type TenantFixture = {
  tenantId: string
  organizationId: string
}

async function submitOnboarding(request: APIRequestContext, email: string, organizationName: string): Promise<void> {
  const response = await request.post(`${BASE_URL}/api/onboarding/onboarding`, {
    data: {
      email,
      firstName: 'Preset',
      lastName: 'Scope',
      organizationName,
      termsAccepted: true,
      marketingConsent: false,
      locale: 'en',
    },
  })
  expect(response.status(), 'onboarding submission should succeed').toBe(200)
}

async function waitForPreparationComplete(request: APIRequestContext, requestId: string, tenantId: string): Promise<void> {
  const deadline = Date.now() + PREPARATION_DEADLINE_MS
  let nextStatusPollAt = 0
  let lastState: { preparation_completed_at: Date | null; preparation_started_at: Date | null } | null = null
  while (Date.now() < deadline) {
    if (Date.now() >= nextStatusPollAt) {
      nextStatusPollAt = Date.now() + STATUS_POLL_INTERVAL_MS
      await pollOnboardingStatus(request, tenantId).catch(() => undefined)
    }
    lastState = await withClient(async (client) => {
      const result = await client.query<{
        preparation_completed_at: Date | null
        preparation_started_at: Date | null
      }>(
        'select preparation_completed_at, preparation_started_at from onboarding_requests where id = $1',
        [requestId],
      )
      return result.rows[0] ?? null
    })
    if (lastState?.preparation_completed_at && !lastState.preparation_started_at) return
    await new Promise((resolve) => setTimeout(resolve, STATE_READ_INTERVAL_MS))
  }
  expect(lastState?.preparation_completed_at, 'workspace preparation should complete').toBeTruthy()
  expect(lastState?.preparation_started_at, 'deferred preparation lease should be cleared after completion').toBeNull()
}

async function createTenantFixture(label: string): Promise<TenantFixture> {
  return withClient(async (client) => {
    const tenant = await client.query<{ id: string }>(
      `insert into tenants (name, is_active, created_at, updated_at)
       values ($1, true, now(), now()) returning id`,
      [label],
    )
    const tenantId = tenant.rows[0].id
    const org = await client.query<{ id: string }>(
      `insert into organizations (tenant_id, name, is_active, depth, created_at, updated_at)
       values ($1, $2, true, 0, now(), now()) returning id`,
      [tenantId, `${label} Org`],
    )
    return { tenantId, organizationId: org.rows[0].id }
  })
}

async function dropTenantFixture(fixture: TenantFixture | null): Promise<void> {
  if (!fixture) return
  await withClient(async (client) => {
    await client.query('delete from integration_logs where tenant_id = $1', [fixture.tenantId])
    await client.query('delete from integration_states where tenant_id = $1', [fixture.tenantId])
    await client.query('delete from integration_credentials where tenant_id = $1', [fixture.tenantId])
    await client.query('delete from encryption_maps where tenant_id = $1', [fixture.tenantId])
    await client.query('delete from organizations where tenant_id = $1', [fixture.tenantId])
    await client.query('delete from tenants where id = $1', [fixture.tenantId])
  })
}

async function listTenantIntegrationCredentials(tenantId: string, integrationIds: readonly string[]): Promise<string[]> {
  return withClient(async (client) => {
    const result = await client.query<{ integration_id: string }>(
      `select integration_id
         from integration_credentials
        where tenant_id = $1
          and user_id is null
          and credential_key is null
          and deleted_at is null
          and integration_id = any($2::text[])
        order by integration_id asc`,
      [tenantId, [...integrationIds]],
    )
    return result.rows.map((row) => row.integration_id)
  })
}

async function listEnabledTenantIntegrations(tenantId: string, integrationIds: readonly string[]): Promise<string[]> {
  return withClient(async (client) => {
    const result = await client.query<{ integration_id: string }>(
      `select integration_id
         from integration_states
        where tenant_id = $1
          and is_enabled = true
          and deleted_at is null
          and integration_id = any($2::text[])
        order by integration_id asc`,
      [tenantId, [...integrationIds]],
    )
    return result.rows.map((row) => row.integration_id)
  })
}

async function listTenantSystemEmailChannels(tenantId: string): Promise<string[]> {
  return withClient(async (client) => {
    const result = await client.query<{ provider_key: string }>(
      `select provider_key
         from communication_channels
        where tenant_id = $1
          and user_id is null
          and deleted_at is null
          and provider_key = any($2::text[])
        order by provider_key asc`,
      [tenantId, [...SYSTEM_EMAIL_PROVIDER_KEYS]],
    )
    return result.rows.map((row) => row.provider_key)
  })
}

test.describe('TC-ONB-008: integration environment preset tenant isolation (#13871)', () => {
  test('live self-service onboarding verification stores no preset credentials, enabled states, or system email channels', async ({ request }) => {
    const unique = randomUUID().slice(0, 8)
    const email = `qa-preset-scope-${unique}@example.test`
    let selfServiceTenantId: string | null = null

    try {
      const organizationName = `QA Preset Scope ${unique}`
      await submitOnboarding(request, email, organizationName)
      const requestId = await readOnboardingRequestId(email)
      const verificationLink = await waitForOnboardingVerificationLink(email)
      const token = verificationLink.searchParams.get('token')
      expect(token, 'verification link should carry a token').toBeTruthy()

      const verifyRes = await request.post(`${BASE_URL}/api/onboarding/verify`, {
        data: {
          token,
          firstName: 'Preset',
          lastName: 'Scope',
          organizationName,
          password: ONBOARDING_PASSWORD,
          confirmPassword: ONBOARDING_PASSWORD,
          locale: 'en',
        },
        timeout: 120_000,
      })
      expect(verifyRes.status()).toBe(200)
      const verifyBody = await verifyRes.json() as { ok?: boolean; tenantId?: string; redirectUrl?: string }
      expect(verifyBody.ok).toBe(true)
      expect(verifyBody.tenantId, 'verify response should include provisioned tenant id').toBeTruthy()
      selfServiceTenantId = verifyBody.tenantId!

      await waitForPreparationComplete(request, requestId, selfServiceTenantId)

      expect(
        await listTenantIntegrationCredentials(selfServiceTenantId, PRESET_PROVIDER_IDS),
        'self-service tenant must receive zero preset provider credentials',
      ).toEqual([])
      expect(
        await listEnabledTenantIntegrations(selfServiceTenantId, PRESET_PROVIDER_IDS),
        'self-service tenant must have zero preset providers enabled',
      ).toEqual([])
      expect(
        await listTenantSystemEmailChannels(selfServiceTenantId),
        'self-service tenant must receive zero preset system email channels',
      ).toEqual([])
    } finally {
      await purgeOnboardingFixture(email, selfServiceTenantId)
    }
  })

  test('provider setup hooks and runModuleIntegrationPresets apply env presets only to initialize and allowlisted tenants', async () => {
    const unique = randomUUID().slice(0, 8)
    let initFixture: TenantFixture | null = null
    let allowlistedFixture: TenantFixture | null = null
    let blockedSeedFixture: TenantFixture | null = null

    const savedEnv = {
      OM_INTEGRATION_SHOPIFY_SHOP_DOMAIN: process.env.OM_INTEGRATION_SHOPIFY_SHOP_DOMAIN,
      OM_INTEGRATION_SHOPIFY_CLIENT_ID: process.env.OM_INTEGRATION_SHOPIFY_CLIENT_ID,
      OM_INTEGRATION_SHOPIFY_CLIENT_SECRET: process.env.OM_INTEGRATION_SHOPIFY_CLIENT_SECRET,
      OM_INTEGRATION_SHOPIFY_API_VERSION: process.env.OM_INTEGRATION_SHOPIFY_API_VERSION,
      OM_INTEGRATION_SHOPIFY_FORCE: process.env.OM_INTEGRATION_SHOPIFY_FORCE,
      OM_INTEGRATION_STRIPE_PUBLISHABLE_KEY: process.env.OM_INTEGRATION_STRIPE_PUBLISHABLE_KEY,
      OM_INTEGRATION_STRIPE_SECRET_KEY: process.env.OM_INTEGRATION_STRIPE_SECRET_KEY,
      OM_INTEGRATION_STRIPE_WEBHOOK_SECRET: process.env.OM_INTEGRATION_STRIPE_WEBHOOK_SECRET,
      OM_INTEGRATION_STRIPE_ENABLED: process.env.OM_INTEGRATION_STRIPE_ENABLED,
      OPENMERCATO_STRIPE_ENABLED: process.env.OPENMERCATO_STRIPE_ENABLED,
      STRIPE_ENABLED: process.env.STRIPE_ENABLED,
      OM_INTEGRATION_STRIPE_API_VERSION: process.env.OM_INTEGRATION_STRIPE_API_VERSION,
      OPENMERCATO_STRIPE_API_VERSION: process.env.OPENMERCATO_STRIPE_API_VERSION,
      STRIPE_API_VERSION: process.env.STRIPE_API_VERSION,
      OM_INTEGRATION_STRIPE_FORCE_PRECONFIGURE: process.env.OM_INTEGRATION_STRIPE_FORCE_PRECONFIGURE,
      OPENMERCATO_STRIPE_FORCE_PRECONFIGURE: process.env.OPENMERCATO_STRIPE_FORCE_PRECONFIGURE,
      STRIPE_FORCE_PRECONFIGURE: process.env.STRIPE_FORCE_PRECONFIGURE,
      [INTEGRATION_PRESET_TENANTS_ENV]: process.env[INTEGRATION_PRESET_TENANTS_ENV],
    }

    try {
      // Load runtime modules from the target app copy so monorepo and standalone (OM_TEST_APP_ROOT)
      // lanes share a single module graph and singleton registries.
      const [
        { bootstrapFromAppRoot },
        { runWithFreshDatabaseExecutionContext },
        { runDatabaseTenantSetup },
        { createRequestContainer },
        { runModuleIntegrationPresets },
      ] = await Promise.all([
        importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')>(
          '@open-mercato/shared/lib/bootstrap/dynamicLoader',
        ),
        importFromAppRuntime<typeof import('@open-mercato/shared/lib/db/runtime')>(
          '@open-mercato/shared/lib/db/runtime',
        ),
        importFromAppRuntime<typeof import('@open-mercato/shared/lib/db/setup')>(
          '@open-mercato/shared/lib/db/setup',
        ),
        importFromAppRuntime<typeof import('@open-mercato/shared/lib/di/container')>(
          '@open-mercato/shared/lib/di/container',
        ),
        importFromAppRuntime<typeof import('@open-mercato/shared/modules/setup')>(
          '@open-mercato/shared/modules/setup',
        ),
      ])

      const bootstrap = await bootstrapFromAppRoot(APP_ROOT) as {
        modules: ModuleLike[]
      }
      const targetModules = bootstrap.modules.filter(
        (mod) => mod.id === 'sync_shopify' || mod.id === 'gateway_stripe',
      )
      expect(targetModules.map((mod) => mod.id).sort()).toEqual(['gateway_stripe', 'sync_shopify'])

      process.env.OM_INTEGRATION_SHOPIFY_SHOP_DOMAIN = `qa-preset-${unique}.myshopify.com`
      process.env.OM_INTEGRATION_SHOPIFY_CLIENT_ID = `shopify-client-${unique}`
      process.env.OM_INTEGRATION_SHOPIFY_CLIENT_SECRET = `shopify-secret-${unique}`
      delete process.env.OM_INTEGRATION_SHOPIFY_API_VERSION
      delete process.env.OM_INTEGRATION_SHOPIFY_FORCE
      process.env.OM_INTEGRATION_STRIPE_PUBLISHABLE_KEY = `pk_test_${unique}`
      process.env.OM_INTEGRATION_STRIPE_SECRET_KEY = `sk_test_${unique}`
      process.env.OM_INTEGRATION_STRIPE_WEBHOOK_SECRET = `whsec_${unique}`
      delete process.env.OM_INTEGRATION_STRIPE_ENABLED
      delete process.env.OPENMERCATO_STRIPE_ENABLED
      delete process.env.STRIPE_ENABLED
      delete process.env.OM_INTEGRATION_STRIPE_API_VERSION
      delete process.env.OPENMERCATO_STRIPE_API_VERSION
      delete process.env.STRIPE_API_VERSION
      delete process.env.OM_INTEGRATION_STRIPE_FORCE_PRECONFIGURE
      delete process.env.OPENMERCATO_STRIPE_FORCE_PRECONFIGURE
      delete process.env.STRIPE_FORCE_PRECONFIGURE
      delete process.env[INTEGRATION_PRESET_TENANTS_ENV]

      initFixture = await createTenantFixture(`QA Init Preset ${unique}`)
      allowlistedFixture = await createTenantFixture(`QA Allowlisted Preset ${unique}`)
      blockedSeedFixture = await createTenantFixture(`QA Unallowlisted Preset ${unique}`)

      const container = await runWithFreshDatabaseExecutionContext(
        { kind: 'maintenance', tenantId: null, source: 'cli', operation: 'tc-onb-008-preset-scope' },
        () => createRequestContainer(),
      )
      try {
        const em = container.resolve('em') as EntityManager
        const invokeTenantHook = async (
          context: InitSetupContext,
          callback: (dbContext: InitSetupContext) => Promise<void>,
        ) => runDatabaseTenantSetup(context, callback)

        // Self-service context: running onTenantCreated, seedDefaults, and runModuleIntegrationPresets
        // must leave the tenant completely untouched even if OM_INTEGRATION_PRESET_TENANTS names it.
        process.env[INTEGRATION_PRESET_TENANTS_ENV] = `${blockedSeedFixture.tenantId},*`
        const selfServiceCtx: InitSetupContext = {
          em: em.fork(),
          container,
          tenantId: blockedSeedFixture.tenantId,
          organizationId: blockedSeedFixture.organizationId,
          creationSource: 'self-service',
        }
        for (const mod of targetModules) {
          if (mod.setup?.onTenantCreated) {
            await invokeTenantHook(selfServiceCtx, (dbCtx) => mod.setup!.onTenantCreated!(dbCtx))
          }
          if (mod.setup?.seedDefaults) {
            await invokeTenantHook(selfServiceCtx, (dbCtx) => mod.setup!.seedDefaults!(dbCtx))
          }
        }
        const selfServiceRun = await runModuleIntegrationPresets({
          modules: targetModules,
          context: selfServiceCtx,
          env: { ...process.env, [INTEGRATION_PRESET_TENANTS_ENV]: `${blockedSeedFixture.tenantId},*` },
          invoke: async (_mod, hook, context) => invokeTenantHook(context, hook),
        })
        expect(selfServiceRun).toEqual({ applied: false, executedModules: [] })
        expect(await listTenantIntegrationCredentials(blockedSeedFixture.tenantId, ['sync_shopify', 'gateway_stripe'])).toEqual([])
        expect(await listEnabledTenantIntegrations(blockedSeedFixture.tenantId, ['sync_shopify', 'gateway_stripe'])).toEqual([])

        // Initialize context: operator-initialized tenant receives both presets with no allowlist env needed.
        delete process.env[INTEGRATION_PRESET_TENANTS_ENV]
        const initRun = await runModuleIntegrationPresets({
          modules: targetModules,
          context: {
            em: em.fork(),
            container,
            tenantId: initFixture.tenantId,
            organizationId: initFixture.organizationId,
            creationSource: 'initialize',
          },
          invoke: async (_mod, hook, context) => invokeTenantHook(context, hook),
        })
        expect(initRun.applied).toBe(true)
        expect(initRun.executedModules.sort()).toEqual(['gateway_stripe', 'sync_shopify'])
        expect(await listTenantIntegrationCredentials(initFixture.tenantId, ['sync_shopify', 'gateway_stripe'])).toEqual([
          'gateway_stripe',
          'sync_shopify',
        ])
        expect(await listEnabledTenantIntegrations(initFixture.tenantId, ['sync_shopify', 'gateway_stripe'])).toEqual([
          'gateway_stripe',
          'sync_shopify',
        ])

        // seed-defaults context: only the explicitly allowlisted tenant receives presets.
        process.env[INTEGRATION_PRESET_TENANTS_ENV] = allowlistedFixture.tenantId
        const unallowlistedRun = await runModuleIntegrationPresets({
          modules: targetModules,
          context: {
            em: em.fork(),
            container,
            tenantId: blockedSeedFixture.tenantId,
            organizationId: blockedSeedFixture.organizationId,
            creationSource: 'seed-defaults',
          },
          invoke: async (_mod, hook, context) => invokeTenantHook(context, hook),
        })
        expect(unallowlistedRun).toEqual({ applied: false, executedModules: [] })
        expect(await listTenantIntegrationCredentials(blockedSeedFixture.tenantId, ['sync_shopify', 'gateway_stripe'])).toEqual([])

        const allowlistedRun = await runModuleIntegrationPresets({
          modules: targetModules,
          context: {
            em: em.fork(),
            container,
            tenantId: allowlistedFixture.tenantId,
            organizationId: allowlistedFixture.organizationId,
            creationSource: 'seed-defaults',
          },
          invoke: async (_mod, hook, context) => invokeTenantHook(context, hook),
        })
        expect(allowlistedRun.applied).toBe(true)
        expect(await listTenantIntegrationCredentials(allowlistedFixture.tenantId, ['sync_shopify', 'gateway_stripe'])).toEqual([
          'gateway_stripe',
          'sync_shopify',
        ])
        expect(await listEnabledTenantIntegrations(allowlistedFixture.tenantId, ['sync_shopify', 'gateway_stripe'])).toEqual([
          'gateway_stripe',
          'sync_shopify',
        ])
      } finally {
        await container.dispose()
      }
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await Promise.all([
        dropTenantFixture(initFixture),
        dropTenantFixture(allowlistedFixture),
        dropTenantFixture(blockedSeedFixture),
      ])
    }
  })
})

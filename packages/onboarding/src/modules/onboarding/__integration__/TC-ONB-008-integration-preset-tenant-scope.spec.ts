import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test, type APIRequestContext } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import { bootstrapFromAppRoot } from '@open-mercato/shared/lib/bootstrap/dynamicLoader'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import {
  INTEGRATION_PRESET_TENANTS_ENV,
  runModuleIntegrationPresets,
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

const APP_ROOT = path.resolve(process.env.OM_TEST_APP_ROOT?.trim() || path.resolve(process.cwd(), 'apps/mercato'))
const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const ONBOARDING_PASSWORD = 'PresetScopeTest123!'
const PREPARATION_DEADLINE_MS = 180_000
const PRESET_PROVIDER_IDS = [
  'sync_shopify',
  'sync_akeneo',
  'tillio',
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
      password: ONBOARDING_PASSWORD,
      confirmPassword: ONBOARDING_PASSWORD,
      termsAccepted: true,
      marketingConsent: false,
      locale: 'en',
    },
  })
  expect(response.status(), 'onboarding submission should succeed').toBe(200)
}

async function waitForPreparationComplete(request: APIRequestContext, requestId: string, tenantId: string): Promise<void> {
  const deadline = Date.now() + PREPARATION_DEADLINE_MS
  while (Date.now() < deadline) {
    await pollOnboardingStatus(request, tenantId).catch(() => undefined)
    const row = await withClient(async (client) => {
      const result = await client.query<{ preparation_completed_at: Date | null }>(
        'select preparation_completed_at from onboarding_requests where id = $1',
        [requestId],
      )
      return result.rows[0] ?? null
    })
    if (row?.preparation_completed_at) return
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error(`[internal] onboarding workspace ${tenantId} did not finish preparing within ${PREPARATION_DEADLINE_MS}ms`)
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

test.describe('TC-ONB-008: integration environment preset tenant isolation (#13871)', () => {
  test('self-service sign-up stores no preset credentials while initialize and allowlisted tenants still receive them', async ({ request }) => {
    const unique = randomUUID().slice(0, 8)
    const email = `qa-preset-scope-${unique}@example.test`

    let selfServiceTenantId: string | null = null
    let initFixture: TenantFixture | null = null
    let allowlistedFixture: TenantFixture | null = null
    let blockedSeedFixture: TenantFixture | null = null

    const savedEnv = {
      OM_INTEGRATION_SHOPIFY_SHOP_DOMAIN: process.env.OM_INTEGRATION_SHOPIFY_SHOP_DOMAIN,
      OM_INTEGRATION_SHOPIFY_CLIENT_ID: process.env.OM_INTEGRATION_SHOPIFY_CLIENT_ID,
      OM_INTEGRATION_SHOPIFY_CLIENT_SECRET: process.env.OM_INTEGRATION_SHOPIFY_CLIENT_SECRET,
      OM_INTEGRATION_STRIPE_PUBLISHABLE_KEY: process.env.OM_INTEGRATION_STRIPE_PUBLISHABLE_KEY,
      OM_INTEGRATION_STRIPE_SECRET_KEY: process.env.OM_INTEGRATION_STRIPE_SECRET_KEY,
      OM_INTEGRATION_STRIPE_WEBHOOK_SECRET: process.env.OM_INTEGRATION_STRIPE_WEBHOOK_SECRET,
      [INTEGRATION_PRESET_TENANTS_ENV]: process.env[INTEGRATION_PRESET_TENANTS_ENV],
    }

    try {
      // 1. Live self-service onboarding verification must never store provider preset credentials.
      await submitOnboarding(request, email, `QA Preset Scope ${unique}`)
      const requestId = await readOnboardingRequestId(email)
      const verificationLink = await waitForOnboardingVerificationLink(email)
      const verifyUrl = new URL(verificationLink.pathname + verificationLink.search, BASE_URL).toString()

      const verifyRes = await request.get(verifyUrl, { maxRedirects: 0, timeout: 120_000 })
      expect(verifyRes.status()).toBe(307)
      const location = verifyRes.headers()['location'] ?? ''
      const tenantMatch = /tenant=([0-9a-f-]+)/i.exec(location)
      expect(tenantMatch?.[1], 'redirect should include provisioned tenant id').toBeTruthy()
      selfServiceTenantId = tenantMatch![1]

      await waitForPreparationComplete(request, requestId, selfServiceTenantId)

      expect(
        await listTenantIntegrationCredentials(selfServiceTenantId, PRESET_PROVIDER_IDS),
        'self-service tenant must receive zero preset provider credentials',
      ).toEqual([])
      expect(
        await listEnabledTenantIntegrations(selfServiceTenantId, PRESET_PROVIDER_IDS),
        'self-service tenant must have zero preset providers enabled',
      ).toEqual([])

      // 2. Real provider setup hooks against Postgres with operator presets configured in env.
      const bootstrap = await bootstrapFromAppRoot(APP_ROOT) as {
        modules: ModuleLike[]
        entityIds: Record<string, Record<string, string>>
      }
      const targetRequire = createRequire(path.join(APP_ROOT, 'package.json'))
      const targetEntityIdsPath = targetRequire.resolve('@open-mercato/shared/lib/encryption/entityIds')
      const targetEntityIds = await import(pathToFileURL(targetEntityIdsPath).href) as {
        registerEntityIds: (ids: Record<string, Record<string, string>>) => void
      }
      targetEntityIds.registerEntityIds(bootstrap.entityIds)
      const targetModules = bootstrap.modules.filter(
        (mod) => mod.id === 'sync_shopify' || mod.id === 'gateway_stripe',
      )
      expect(targetModules.map((mod) => mod.id).sort()).toEqual(['gateway_stripe', 'sync_shopify'])

      process.env.OM_INTEGRATION_SHOPIFY_SHOP_DOMAIN = `qa-preset-${unique}.myshopify.com`
      process.env.OM_INTEGRATION_SHOPIFY_CLIENT_ID = `shopify-client-${unique}`
      process.env.OM_INTEGRATION_SHOPIFY_CLIENT_SECRET = `shopify-secret-${unique}`
      process.env.OM_INTEGRATION_STRIPE_PUBLISHABLE_KEY = `pk_test_${unique}`
      process.env.OM_INTEGRATION_STRIPE_SECRET_KEY = `sk_test_${unique}`
      process.env.OM_INTEGRATION_STRIPE_WEBHOOK_SECRET = `whsec_${unique}`
      delete process.env[INTEGRATION_PRESET_TENANTS_ENV]

      initFixture = await createTenantFixture(`QA Init Preset ${unique}`)
      allowlistedFixture = await createTenantFixture(`QA Allowlisted Preset ${unique}`)
      blockedSeedFixture = await createTenantFixture(`QA Unallowlisted Preset ${unique}`)

      const container = await createRequestContainer()
      try {
        const em = container.resolve('em') as EntityManager

        // Self-service context: running onTenantCreated, seedDefaults, and runModuleIntegrationPresets
        // must leave the tenant completely untouched even if OM_INTEGRATION_PRESET_TENANTS names it.
        process.env[INTEGRATION_PRESET_TENANTS_ENV] = `${blockedSeedFixture.tenantId},*`
        for (const mod of targetModules) {
          await mod.setup?.onTenantCreated?.({
            em: em.fork(),
            container,
            tenantId: blockedSeedFixture.tenantId,
            organizationId: blockedSeedFixture.organizationId,
            creationSource: 'self-service',
          })
          await mod.setup?.seedDefaults?.({
            em: em.fork(),
            container,
            tenantId: blockedSeedFixture.tenantId,
            organizationId: blockedSeedFixture.organizationId,
            creationSource: 'self-service',
          })
        }
        const selfServiceRun = await runModuleIntegrationPresets({
          modules: targetModules,
          context: {
            em: em.fork(),
            container,
            tenantId: blockedSeedFixture.tenantId,
            organizationId: blockedSeedFixture.organizationId,
            creationSource: 'self-service',
          },
          env: { ...process.env, [INTEGRATION_PRESET_TENANTS_ENV]: `${blockedSeedFixture.tenantId},*` },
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
      await dropTenantFixture(initFixture).catch(() => undefined)
      await dropTenantFixture(allowlistedFixture).catch(() => undefined)
      await dropTenantFixture(blockedSeedFixture).catch(() => undefined)
      await purgeOnboardingFixture(email, selfServiceTenantId).catch(() => undefined)
    }
  })
})

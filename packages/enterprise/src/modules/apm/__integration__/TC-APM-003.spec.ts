import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { Client } from 'pg'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createApiKeyFixture } from '@open-mercato/core/helpers/integration/apiKeysFixtures'
import {
  isolatedAppInstanceUnavailableReason,
  startIsolatedAppInstance,
  type IsolatedAppInstance,
} from '@open-mercato/core/helpers/integration/appInstance'
import { login, setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { deleteGeneralEntityIfExists, getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { loadApmConfig } from '../lib/config'
import { Hll64 } from '../lib/hll'
import { computeRlBucketKey, RL_UNSCOPED_SENTINEL } from '../lib/rateLimitCollector'
import { createPostgresApmStorage } from '../lib/storage/postgres'
import type { ApmWindowPayload } from '../lib/storage/types'

const RAW_IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/

function buildDatabaseUrl(baseUrl: string, databaseName: string): string {
  const parsed = new URL(baseUrl)
  parsed.pathname = `/${databaseName}`
  return parsed.toString()
}

function buildAdminUrl(baseUrl: string): string {
  const parsed = new URL(baseUrl)
  parsed.pathname = '/postgres'
  return parsed.toString()
}

async function createThrowawayApmDb(baseUrl: string): Promise<{ dbName: string; dbUrl: string; drop: () => Promise<void> }> {
  const dbName = `om_apm_rl_tc003_${randomBytes(4).toString('hex')}`
  const adminUrl = buildAdminUrl(baseUrl)
  const admin = new Client({ connectionString: adminUrl })
  await admin.connect()
  try {
    await admin.query(`CREATE DATABASE "${dbName}"`)
  } finally {
    await admin.end()
  }

  return {
    dbName,
    dbUrl: buildDatabaseUrl(baseUrl, dbName),
    drop: async () => {
      const cleanupClient = new Client({ connectionString: adminUrl })
      await cleanupClient.connect()
      try {
        await cleanupClient.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [dbName],
        )
        await cleanupClient.query(`DROP DATABASE IF EXISTS "${dbName}"`)
      } finally {
        await cleanupClient.end()
      }
    },
  }
}

function buildSyntheticHll(distinctCount: number, seedPrefix: string): Uint8Array {
  const hll = new Hll64()
  const key = Buffer.from('0123456789abcdef', 'utf8')
  for (let i = 0; i < distinctCount; i += 1) {
    hll.addKeyed(key, `${seedPrefix}:${i}`)
  }
  return hll.toBuffer()
}

async function seedRateLimitScenario(
  dbUrl: string,
  appDbUrl: string,
  scenario: 'under_attack' | 'elevated' | 'normal',
  tenantIds: { primary: string; secondary: string },
): Promise<void> {
  const env = {
    NODE_ENV: 'development',
    OM_ENABLE_ENTERPRISE_MODULES: 'true',
    OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
    OM_APM_ENABLED: 'true',
    OM_APM_RL_ENABLED: 'true',
    OM_APM_DATABASE_URL: dbUrl,
    OM_APM_DATABASE_SSL: 'false',
    OM_APM_ALLOW_SHARED_PG_CLUSTER: 'true',
    OM_APM_AUTO_MIGRATE: 'true',
    DATABASE_URL: appDbUrl,
  }
  const config = loadApmConfig(env)
  const storage = createPostgresApmStorage({ config, env })

  try {
    await storage.migrate()
    const nowMinuteMs = Math.floor(Date.now() / 60_000) * 60_000
    const recentBucketIso = new Date(nowMinuteMs - 60_000).toISOString()
    const baselineBucketIso = new Date(nowMinuteMs - 30 * 60_000).toISOString()
    const startedAtIso = new Date(nowMinuteMs - 3_600_000).toISOString()
    const nowIso = new Date().toISOString()

    const limitedCount = scenario === 'under_attack' ? 720 : scenario === 'elevated' ? 140 : 12
    const failClosedCount = scenario === 'under_attack' ? 9 : 0
    const distinctClients = scenario === 'under_attack' ? 28 : scenario === 'elevated' ? 6 : 2

    const instanceId = 'tc-apm-003-pod-1'
    const heartbeat = {
      instanceId,
      role: 'server' as const,
      hostname: 'tc-apm-003-host',
      pid: process.pid,
      appVersion: 'tc-apm-003',
      startedAt: startedAtIso,
      lastSeenAt: nowIso,
    }

    const baselinePayload: ApmWindowPayload = {
      httpBuckets: [],
      signalBuckets: [],
      tenantHealthBuckets: [],
      completeness: {
        bucketTs: baselineBucketIso,
        instanceId,
        droppedEvents: 0,
        flushFailures: 0,
        breakerOpenSeconds: 0,
        routeOverflowHits: 0,
        tenantOverflowHits: 0,
        conflictDroppedRows: 0,
        rlOverflowHits: 0,
        rlShedRows: 0,
      },
      heartbeat,
      rlBuckets: [
        {
          bucketTs: baselineBucketIso,
          instanceId,
          bucketKey: computeRlBucketKey('POST /auth/login', 'auth.login', 'store', tenantIds.primary, RL_UNSCOPED_SENTINEL),
          routeKey: 'POST /auth/login',
          moduleId: 'auth',
          policyKey: 'auth.login',
          source: 'store',
          tenantId: tenantIds.primary,
          orgId: RL_UNSCOPED_SENTINEL,
          limited429Count: 2,
          failClosed503Count: 0,
          failOpenDegradedCount: 0,
          maxRetryAfterSec: 60,
          clientHll: buildSyntheticHll(1, 'baseline'),
          partial: false,
        },
      ],
      rlOffenders: [],
    }

    const recentPayload: ApmWindowPayload = {
      httpBuckets: [],
      signalBuckets: [],
      tenantHealthBuckets: [],
      completeness: {
        bucketTs: recentBucketIso,
        instanceId,
        droppedEvents: 0,
        flushFailures: 0,
        breakerOpenSeconds: 0,
        routeOverflowHits: 0,
        tenantOverflowHits: 0,
        conflictDroppedRows: 0,
        rlOverflowHits: scenario === 'under_attack' ? 14 : 0,
        rlShedRows: scenario === 'under_attack' ? 7 : 0,
      },
      heartbeat,
      rlBuckets: [
        {
          bucketTs: recentBucketIso,
          instanceId,
          bucketKey: computeRlBucketKey('POST /auth/login', 'auth.login', 'store', tenantIds.primary, RL_UNSCOPED_SENTINEL),
          routeKey: 'POST /auth/login',
          moduleId: 'auth',
          policyKey: 'auth.login',
          source: 'store',
          tenantId: tenantIds.primary,
          orgId: RL_UNSCOPED_SENTINEL,
          limited429Count: limitedCount,
          failClosed503Count: failClosedCount,
          failOpenDegradedCount: 0,
          maxRetryAfterSec: 60,
          clientHll: buildSyntheticHll(distinctClients, `recent-${scenario}`),
          partial: false,
        },
        {
          bucketTs: recentBucketIso,
          instanceId,
          bucketKey: computeRlBucketKey('GET /api/catalog/products', 'api.catalog', 'admission', tenantIds.secondary, RL_UNSCOPED_SENTINEL),
          routeKey: 'GET /api/catalog/products',
          moduleId: 'catalog',
          policyKey: 'api.catalog',
          source: 'admission',
          tenantId: tenantIds.secondary,
          orgId: RL_UNSCOPED_SENTINEL,
          limited429Count: scenario === 'under_attack' ? 120 : 4,
          failClosed503Count: 0,
          failOpenDegradedCount: 0,
          maxRetryAfterSec: 30,
          clientHll: buildSyntheticHll(3, `secondary-${scenario}`),
          partial: false,
        },
      ],
      rlOffenders: [
        {
          bucketTs: recentBucketIso,
          instanceId,
          clientHash: 'a1b2c3d4e5f60718',
          clientKind: 'ip',
          clientHint: null,
          topRouteKey: 'POST /auth/login',
          topPolicyKey: 'auth.login',
          topSource: 'store',
          tenantId: tenantIds.primary,
          orgId: RL_UNSCOPED_SENTINEL,
          limited429Count: Math.max(1, Math.floor(limitedCount * 0.6)),
          failClosed503Count: failClosedCount,
          estError: 2,
          partial: false,
        },
        {
          bucketTs: recentBucketIso,
          instanceId,
          clientHash: 'f0e1d2c3b4a59687',
          clientKind: 'api_key',
          clientHint: 'api_key:9687',
          topRouteKey: 'GET /api/catalog/products',
          topPolicyKey: 'api.catalog',
          topSource: 'admission',
          tenantId: tenantIds.secondary,
          orgId: RL_UNSCOPED_SENTINEL,
          limited429Count: scenario === 'under_attack' ? 95 : 3,
          failClosed503Count: 0,
          estError: 0,
          partial: false,
        },
      ],
    }

    await storage.writeWindow(baselinePayload)
    await storage.writeWindow(recentPayload)
  } finally {
    await storage.close()
  }
}

/**
 * TC-APM-003: Enterprise APM Rate-Limit Overruns & Attack Visibility API, RBAC, and UI coverage
 */
test.describe('TC-APM-003: Enterprise APM Rate Limits & Attacks API and RBAC', () => {
  test.describe.configure({ timeout: 90_000 })

  test('enforces live installation superadmin access, rejects non-superadmin & API keys, validates query params, and exposes zero raw IPs', async ({
    request,
  }) => {
    const anonRes = await request.get('/api/apm/rate-limits')
    expect(anonRes.status()).toBe(401)
    expect(anonRes.headers()['cache-control']).toContain('no-store')

    const superadminToken = await getAuthToken(request, 'superadmin')
    let nonSuperadmin: ScopedActor | null = null
    let apiKeyId: string | null = null

    try {
      nonSuperadmin = await createMinimalRoleUser(request, {
        label: 'apm-rl-viewer',
        features: ['apm.view'],
      })

      const nonSuperadminRes = await apiRequest(request, 'GET', '/api/apm/rate-limits?range=24h', {
        token: nonSuperadmin.token,
      })
      expect(nonSuperadminRes.status()).toBe(403)
      expect(nonSuperadminRes.headers()['cache-control']).toContain('no-store')

      const apiKey = await createApiKeyFixture(
        request,
        superadminToken,
        `tc-apm-003-key-${randomBytes(3).toString('hex')}`,
        [nonSuperadmin.roleId],
      )
      apiKeyId = apiKey.id
      const apiKeyRes = await request.get('/api/apm/rate-limits?range=24h', {
        headers: { 'x-api-key': apiKey.secret },
      })
      expect(apiKeyRes.status()).toBe(403)
      expect(apiKeyRes.headers()['cache-control']).toContain('no-store')

      const invalidRange = await apiRequest(request, 'GET', '/api/apm/rate-limits?range=999d', {
        token: superadminToken,
      })
      expect(invalidRange.status()).toBe(400)
      expect(invalidRange.headers()['cache-control']).toBe('private, no-store')

      const invalidSource = await apiRequest(request, 'GET', '/api/apm/rate-limits?source=unknown_src', {
        token: superadminToken,
      })
      expect(invalidSource.status()).toBe(400)
      expect(invalidSource.headers()['cache-control']).toBe('private, no-store')

      const invalidTenant = await apiRequest(request, 'GET', '/api/apm/rate-limits?tenantId=not-a-uuid', {
        token: superadminToken,
      })
      expect(invalidTenant.status()).toBe(400)

      const oversizedRoute = await apiRequest(
        request,
        'GET',
        `/api/apm/rate-limits?routeKey=${'a'.repeat(257)}`,
        { token: superadminToken },
      )
      expect(oversizedRoute.status()).toBe(400)

      const blankRoute = await apiRequest(request, 'GET', '/api/apm/rate-limits?routeKey=%20%20', {
        token: superadminToken,
      })
      expect(blankRoute.status()).toBe(400)

      const rlRes = await apiRequest(request, 'GET', '/api/apm/rate-limits?range=24h', {
        token: superadminToken,
      })
      expect([200, 503]).toContain(rlRes.status())
      expect(rlRes.headers()['cache-control']).toBe('private, no-store')
      if (rlRes.status() === 200) {
        const rawText = await rlRes.text()
        expect(rawText).not.toMatch(RAW_IPV4_RE)
        const payload = JSON.parse(rawText) as {
          configured: boolean
          collectionEnabled: boolean
          schemaReady: boolean
          status: { level: string; patterns: string[] }
          kpis: { total429: number; totalFailClosed503: number }
          completeness: { hasOverflowOrShedding: boolean }
        }
        expect(typeof payload.configured).toBe('boolean')
        expect(typeof payload.collectionEnabled).toBe('boolean')
        expect(typeof payload.schemaReady).toBe('boolean')
        expect(typeof payload.status.level).toBe('string')
        expect(Array.isArray(payload.status.patterns)).toBe(true)
        expect(typeof payload.kpis.total429).toBe('number')
        expect(typeof payload.completeness.hasOverflowOrShedding).toBe('boolean')
      }
    } finally {
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/api_keys/keys', apiKeyId)
      if (nonSuperadmin) {
        await nonSuperadmin.cleanup()
      }
    }
  })

  test('deep-linking ?tab=rate-limits hydrates with zero console/hydration errors and supports tab switching', async ({
    page,
  }) => {
    const consoleErrors: string[] = []
    const pageErrors: string[] = []
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })
    page.on('pageerror', (err) => {
      pageErrors.push(String(err))
    })

    await login(page, 'superadmin')
    const overviewResponsePromise = page.waitForResponse(
      (res) => new URL(res.url()).pathname === '/api/apm/overview',
    )
    const rlResponsePromise = page.waitForResponse(
      (res) => new URL(res.url()).pathname === '/api/apm/rate-limits',
    )
    await page.goto('/backend/config/performance-monitoring?tab=rate-limits', {
      waitUntil: 'domcontentloaded',
    })
    await Promise.all([overviewResponsePromise, rlResponsePromise])

    await expect(page.getByRole('heading', { name: /Performance Monitoring/i })).toBeVisible()
    const rateLimitsTab = page.getByRole('radio', { name: /Rate Limits & Attacks/i })
    const overviewTab = page.getByRole('radio', { name: /Overview/i })
    await expect(rateLimitsTab).toBeVisible()
    await expect(overviewTab).toBeVisible()

    await overviewTab.click()
    await expect(page).not.toHaveURL(/tab=rate-limits/)
    await expect(overviewTab).toHaveAttribute('aria-checked', 'true')

    expect(pageErrors).toEqual([])
    const hydrationErrors = consoleErrors.filter((line) => /hydration|mismatch/i.test(line))
    expect(hydrationErrors).toEqual([])
  })
})

test.describe('TC-APM-003: Isolated external APM DB scenarios (attack, filters, paused, disabled 404, UI drill)', () => {
  test.describe.configure({ timeout: 240_000 })

  test('verifies under_attack/elevated/normal/paused states, drill filters, disabled-flag 404, and UI advisory/drill workflow', async ({
    page,
    request,
  }) => {
    const unavailable = isolatedAppInstanceUnavailableReason()
    test.skip(Boolean(unavailable), unavailable ?? undefined)

    const basePgUrl = process.env.OM_APM_TEST_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim()
    test.skip(!basePgUrl, 'Requires OM_APM_TEST_DATABASE_URL or DATABASE_URL for isolated external APM DB provisioning')

    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(superadminToken)
    const primaryTenantId = tenantId || randomUUID()
    const secondaryTenantId = randomUUID()
    const throwawayDb = await createThrowawayApmDb(basePgUrl!)

    let activeInstance: IsolatedAppInstance | null = null
    let pausedInstance: IsolatedAppInstance | null = null
    let disabledInstance: IsolatedAppInstance | null = null

    try {
      activeInstance = await startIsolatedAppInstance({
        env: {
          OM_ENABLE_ENTERPRISE_MODULES: 'true',
          OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
          OM_APM_ENABLED: 'true',
          OM_APM_RL_ENABLED: 'true',
          OM_APM_DATABASE_URL: throwawayDb.dbUrl,
          OM_APM_DATABASE_SSL: 'false',
          OM_APM_ALLOW_SHARED_PG_CLUSTER: 'true',
          OM_APM_AUTO_MIGRATE: 'true',
          OM_APM_RL_HASH_KEY: 'tc-apm-003-test-hash-key-32bytes-minimum!',
          OM_APM_TENANT_ATTRIBUTION: 'health',
        },
      })

      // Seed after app startup so recentBucketIso is always fresh inside the live 5m window
      await seedRateLimitScenario(throwawayDb.dbUrl, basePgUrl!, 'under_attack', {
        primary: primaryTenantId,
        secondary: secondaryTenantId,
      })

      // 1. Verify under_attack API payload + zero raw IPs + drill filters + overview advisory summary
      const attackRes = await request.get(`${activeInstance.baseUrl}/api/apm/rate-limits?range=24h`, {
        headers: { Authorization: `Bearer ${superadminToken}` },
      })
      expect(attackRes.status()).toBe(200)
      expect(attackRes.headers()['cache-control']).toBe('private, no-store')
      const attackRaw = await attackRes.text()
      expect(attackRaw).not.toMatch(RAW_IPV4_RE)
      const attackData = JSON.parse(attackRaw) as {
        schemaReady: boolean
        status: { level: string; patterns: string[] }
        kpis: { total429: number; totalFailClosed503: number }
        completeness: { hasOverflowOrShedding: boolean; rlShedRows: number }
        topRoutes: Array<{ routeKey: string; policyKey: string }>
        topOffenders: Array<{ clientHash: string }>
      }
      expect(attackData.schemaReady).toBe(true)
      expect(attackData.status.level).toBe('under_attack')
      expect(attackData.status.patterns).toContain('auth_targeting')
      expect(attackData.status.patterns).toContain('store_degradation')
      expect(attackData.kpis.total429).toBeGreaterThanOrEqual(720)
      expect(attackData.kpis.totalFailClosed503).toBe(9)
      expect(attackData.completeness.hasOverflowOrShedding).toBe(true)
      expect(attackData.topRoutes.length).toBeGreaterThanOrEqual(2)
      expect(attackData.topOffenders.length).toBeGreaterThanOrEqual(2)

      const filteredRouteRes = await request.get(
        `${activeInstance.baseUrl}/api/apm/rate-limits?range=24h&routeKey=${encodeURIComponent('POST /auth/login')}&policyKey=auth.login&source=store&tenantId=${encodeURIComponent(primaryTenantId)}`,
        { headers: { Authorization: `Bearer ${superadminToken}` } },
      )
      expect(filteredRouteRes.status()).toBe(200)
      const filteredData = (await filteredRouteRes.json()) as {
        topRoutes: Array<{ routeKey: string }>
        kpis: { total429: number }
      }
      expect(filteredData.topRoutes.every((r) => r.routeKey === 'POST /auth/login')).toBe(true)
      expect(filteredData.kpis.total429).toBe(722)

      const overviewRes = await request.get(`${activeInstance.baseUrl}/api/apm/overview?range=24h`, {
        headers: { Authorization: `Bearer ${superadminToken}` },
      })
      expect(overviewRes.status()).toBe(200)
      const overviewData = (await overviewRes.json()) as {
        rateLimits?: { level: string; total429: number; totalFailClosed503: number }
      }
      expect(overviewData.rateLimits?.level).toBe('under_attack')
      expect(overviewData.rateLimits?.totalFailClosed503).toBe(9)

      // 2. Verify UI Overview advisory strip -> tab jump -> Attack Hero, 6 KPIs, chart, tables, drill filter & shedding alert
      const consoleErrors: string[] = []
      const pageErrors: string[] = []
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text())
      })
      page.on('pageerror', (err) => {
        pageErrors.push(String(err))
      })

      await setAuthSessionCookies(page, superadminToken, { baseUrl: activeInstance.baseUrl })
      const overviewFetch = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/apm/overview')
      await page.goto(`${activeInstance.baseUrl}/backend/config/performance-monitoring`, {
        waitUntil: 'domcontentloaded',
      })
      await overviewFetch

      const inspectTabBtn = page.getByRole('button', { name: /Inspect Rate Limits/i })
      await expect(inspectTabBtn).toBeVisible()

      const rlTabFetch = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/apm/rate-limits')
      await inspectTabBtn.click()
      await rlTabFetch

      await expect(page.getByRole('heading', { name: /Under attack/i })).toBeVisible()
      await expect(page.getByText(/High-volume protection active/i)).toBeVisible()
      await expect(page.getByText('Blocked (429)', { exact: true })).toBeVisible()
      await expect(page.getByText('Fail-Closed (503)', { exact: true })).toBeVisible()
      await expect(page.getByRole('heading', { name: /Overruns & Distinct Clients Timeline/i })).toBeVisible()
      await expect(page.getByRole('heading', { name: /Top Offenders/i })).toBeVisible()
      await expect(page.getByRole('heading', { name: /Affected Routes & Policies/i })).toBeVisible()

      // Click <Button> cell drill trigger for POST /auth/login
      const drillFetch = page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === '/api/apm/rate-limits'
          && new URL(res.url()).searchParams.get('routeKey') === 'POST /auth/login',
      )
      await page.getByRole('button', { name: 'POST /auth/login' }).first().click()
      await drillFetch

      const clearBtn = page.getByRole('button', { name: /Clear filters/i })
      await expect(clearBtn).toBeVisible()
      const clearFetch = page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === '/api/apm/rate-limits'
          && !new URL(res.url()).searchParams.has('routeKey'),
      )
      await clearBtn.click()
      await clearFetch
      await expect(clearBtn).toBeHidden()

      expect(pageErrors).toEqual([])
      expect(consoleErrors.filter((line) => /hydration|mismatch/i.test(line))).toEqual([])

      await activeInstance.stop()
      activeInstance = null

      // 3. Verify paused state when OM_APM_ENABLED=false
      pausedInstance = await startIsolatedAppInstance({
        env: {
          OM_ENABLE_ENTERPRISE_MODULES: 'true',
          OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
          OM_APM_ENABLED: 'false',
          OM_APM_DATABASE_URL: throwawayDb.dbUrl,
          OM_APM_DATABASE_SSL: 'false',
          OM_APM_ALLOW_SHARED_PG_CLUSTER: 'true',
          OM_APM_AUTO_MIGRATE: 'false',
        },
      })
      const pausedRes = await request.get(`${pausedInstance.baseUrl}/api/apm/rate-limits?range=24h`, {
        headers: { Authorization: `Bearer ${superadminToken}` },
      })
      expect(pausedRes.status()).toBe(200)
      const pausedData = (await pausedRes.json()) as {
        collectionEnabled: boolean
        status: { level: string }
      }
      expect(pausedData.collectionEnabled).toBe(false)
      expect(pausedData.status.level).toBe('paused')
      await pausedInstance.stop()
      pausedInstance = null

      // 4. Verify elevated & normal states against fresh throwaway rows
      const elevatedDb = await createThrowawayApmDb(basePgUrl!)
      try {
        const elevatedApp = await startIsolatedAppInstance({
          env: {
            OM_ENABLE_ENTERPRISE_MODULES: 'true',
            OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
            OM_APM_ENABLED: 'true',
            OM_APM_RL_ENABLED: 'true',
            OM_APM_DATABASE_URL: elevatedDb.dbUrl,
            OM_APM_DATABASE_SSL: 'false',
            OM_APM_ALLOW_SHARED_PG_CLUSTER: 'true',
            OM_APM_AUTO_MIGRATE: 'true',
            OM_APM_RL_HASH_KEY: 'tc-apm-003-test-hash-key-32bytes-minimum!',
          },
        })
        try {
          await seedRateLimitScenario(elevatedDb.dbUrl, basePgUrl!, 'elevated', {
            primary: primaryTenantId,
            secondary: secondaryTenantId,
          })
          const elevRes = await request.get(`${elevatedApp.baseUrl}/api/apm/rate-limits?range=24h`, {
            headers: { Authorization: `Bearer ${superadminToken}` },
          })
          expect(elevRes.status()).toBe(200)
          const elevBody = (await elevRes.json()) as { status: { level: string } }
          expect(elevBody.status.level).toBe('elevated')
        } finally {
          await elevatedApp.stop()
        }
      } finally {
        await elevatedDb.drop()
      }

      const normalDb = await createThrowawayApmDb(basePgUrl!)
      try {
        const normalApp = await startIsolatedAppInstance({
          env: {
            OM_ENABLE_ENTERPRISE_MODULES: 'true',
            OM_ENABLE_ENTERPRISE_MODULES_APM: 'true',
            OM_APM_ENABLED: 'true',
            OM_APM_RL_ENABLED: 'true',
            OM_APM_DATABASE_URL: normalDb.dbUrl,
            OM_APM_DATABASE_SSL: 'false',
            OM_APM_ALLOW_SHARED_PG_CLUSTER: 'true',
            OM_APM_AUTO_MIGRATE: 'true',
            OM_APM_RL_HASH_KEY: 'tc-apm-003-test-hash-key-32bytes-minimum!',
          },
        })
        try {
          await seedRateLimitScenario(normalDb.dbUrl, basePgUrl!, 'normal', {
            primary: primaryTenantId,
            secondary: secondaryTenantId,
          })
          const normRes = await request.get(`${normalApp.baseUrl}/api/apm/rate-limits?range=24h`, {
            headers: { Authorization: `Bearer ${superadminToken}` },
          })
          expect(normRes.status()).toBe(200)
          const normBody = (await normRes.json()) as { status: { level: string } }
          expect(normBody.status.level).toBe('normal')
        } finally {
          await normalApp.stop()
        }
      } finally {
        await normalDb.drop()
      }

      // 5. Verify disabled-flag fail-closed 404
      disabledInstance = await startIsolatedAppInstance({
        env: {
          OM_ENABLE_ENTERPRISE_MODULES: 'true',
          OM_ENABLE_ENTERPRISE_MODULES_APM: 'false',
        },
      })
      const disabledRes = await request.get(`${disabledInstance.baseUrl}/api/apm/rate-limits?range=24h`, {
        headers: { Authorization: `Bearer ${superadminToken}` },
      })
      expect(disabledRes.status()).toBe(404)
    } finally {
      await Promise.allSettled([
        activeInstance?.stop(),
        pausedInstance?.stop(),
        disabledInstance?.stop(),
        throwawayDb.drop(),
      ])
    }
  })
})

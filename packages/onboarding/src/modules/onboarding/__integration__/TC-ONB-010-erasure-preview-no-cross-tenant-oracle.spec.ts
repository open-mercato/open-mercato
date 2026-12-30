import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadEnv } from 'dotenv'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { hashForLookup, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'

export const integrationMeta = {
  description: 'Erasure preview does not reveal cross-tenant accounts via onboarding_existing_account_notices while tenant-scoped onboarding_requests erasure continues working',
  dependsOnModules: ['onboarding', 'data_exit', 'auth', 'directory'],
  requiredEnvVars: ['OM_ENABLE_ENTERPRISE_MODULES'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const defaultAppDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : defaultAppDir

loadEnv({ path: path.resolve(runtimeAppRoot, '.env') })

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const TERMINAL_RUN_STATUS_RE = /^(completed|incomplete|failed|cancelled|expired|refused)$/

type ErasurePreviewResponse = {
  canApply: boolean
  planHash: string
  confirmationPhrase: string
  blockers?: unknown[]
  totals: {
    deleted: number
    anonymized: number
    retained: number
    filesToDelete: number
    blockers: number
  }
  classes: Array<{
    classId: string
    moduleId: string
    deleted: number
    anonymized: number
    tableBreakdown: Array<{ table: string; action: string; count: number }>
  }>
}

async function waitForRunCompleted(
  request: APIRequestContext,
  token: string,
  runId: string,
): Promise<void> {
  let lastStatus = 'missing'
  await expect
    .poll(
      async () => {
        const res = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}`, { token })
        if (res.status() !== 200) return `http-${res.status()}`
        const body = await readJsonSafe<{ run?: { status?: string } }>(res)
        lastStatus = body?.run?.status ?? 'missing'
        return lastStatus
      },
      { intervals: [100, 250, 500], timeout: 15_000 },
    )
    .toMatch(TERMINAL_RUN_STATUS_RE)
  expect(lastStatus, `data_exit run ${runId} should complete`).toBe('completed')
}

async function cleanupDataExitRun(runId: string): Promise<void> {
  await withClient(async (client) => {
    await client.query('delete from data_exit_part_files where run_id = $1', [runId]).catch(() => undefined)
    await client.query('delete from data_exit_parts where run_id = $1', [runId]).catch(() => undefined)
    await client.query('delete from data_exit_run_items where run_id = $1', [runId])
    const deleted = await client.query<{ progress_job_id: string | null }>(
      'delete from data_exit_runs where id = $1 returning progress_job_id',
      [runId],
    )
    const progressJobId = deleted.rows[0]?.progress_job_id
    if (progressJobId) {
      await client.query('delete from progress_jobs where id = $1', [progressJobId]).catch(() => undefined)
    }
  })
}

async function createIsolatedTenantOrg(
  request: APIRequestContext,
  superToken: string,
  label: string,
  cleanup: Array<() => Promise<unknown>>,
): Promise<{ tenantId: string; organizationId: string }> {
  const tenantRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
    token: superToken,
    data: { name: label },
  })
  expect(tenantRes.status(), `create tenant ${label}`).toBe(201)
  const tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantRes))?.id, 'Expected tenant id')
  cleanup.unshift(() => deleteGeneralEntityIfExists(request, superToken, '/api/directory/tenants', tenantId))

  const organizationId = await createOrganizationFixture(request, superToken, {
    name: `${label} Org`,
    tenantId,
  })
  cleanup.unshift(() => deleteOrganizationIfExists(request, superToken, organizationId))

  return { tenantId, organizationId }
}

async function createScopedErasureOperator(
  request: APIRequestContext,
  superToken: string,
  scope: { tenantId: string; organizationId: string },
  cleanup: Array<() => Promise<unknown>>,
): Promise<string> {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const roleName = `qa-onb-010-op-${suffix}`
  const email = `${roleName}@example.test`
  const password = `Aa123!${suffix}`

  const roleId = await createRoleFixture(request, superToken, {
    name: roleName,
    tenantId: scope.tenantId,
  })
  cleanup.unshift(() => deleteRoleIfExists(request, superToken, roleId))

  await setRoleAclFeatures(request, superToken, {
    roleId,
    features: ['data_exit.view', 'data_exit.subject_anonymize', 'data_exit.subject_delete'],
    organizations: [scope.organizationId],
  })

  const userId = await createUserFixture(request, superToken, {
    email,
    password,
    organizationId: scope.organizationId,
    roles: [roleId],
  })
  cleanup.unshift(() => deleteUserIfExists(request, superToken, userId))

  return getAuthToken(request, email, password)
}

async function insertOnboardingRequestFixture(
  params: {
    email: string
    tenantId: string
    organizationId: string
    userId?: string | null
  },
  cleanup: Array<() => Promise<unknown>>,
): Promise<string> {
  const id = randomUUID()
  const tokenHash = createHash('sha256').update(`tok-${id}`).digest('hex')
  const emailHash = hashForLookup(params.email)
  await withClient(async (client) => {
    await client.query(
      `insert into onboarding_requests
        (id, email, email_hash, token_hash, status, first_name, last_name, organization_name,
         locale, terms_accepted, marketing_consent, expires_at, tenant_id, organization_id, user_id, created_at, updated_at)
       values ($1, $2, $3, $4, 'completed', 'Fixture', 'Subject', 'Fixture Org',
         'en', true, false, now() + interval '1 day', $5, $6, $7, now(), now())`,
      [id, params.email, emailHash, tokenHash, params.tenantId, params.organizationId, params.userId ?? null],
    )
  })
  cleanup.unshift(() =>
    withClient((client) => client.query('delete from onboarding_requests where id = $1', [id])),
  )
  return id
}

/**
 * TC-ONB-010: Erasure preview must not reveal whether an email address has an account in another tenant
 * Source: GitHub issue #13935
 */
test.describe('TC-ONB-010: onboarding erasure preview cross-tenant isolation', () => {
  test('returns identical erasure preview for an email registered in another tenant vs an unregistered email, while still erasing tenant-scoped onboarding_requests', async ({
    request,
    baseURL,
  }) => {
    test.setTimeout(90_000)
    expect(process.env.DATABASE_URL?.trim(), 'DATABASE_URL is required').toBeTruthy()
    const resolvedBaseUrl = baseURL ?? BASE_URL
    const superToken = await getAuthToken(request, 'superadmin')
    const cleanup: Array<() => Promise<unknown>> = []

    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const otherTenantEmail = `qa-onb-010-other-${suffix}@example.test`
    const unregisteredEmail = `qa-onb-010-fresh-${suffix}@example.test`
    const tenantAEmail = `qa-onb-010-local-${suffix}@example.test`
    const otherTenantEmailHash = hashForLookup(otherTenantEmail)
    const otherTenantHashCandidates = lookupHashCandidates(otherTenantEmail)

    try {
      const tenantA = await createIsolatedTenantOrg(request, superToken, `QA ONB-010 A ${suffix}`, cleanup)
      const tenantB = await createIsolatedTenantOrg(request, superToken, `QA ONB-010 B ${suffix}`, cleanup)

      const operatorAToken = await createScopedErasureOperator(request, superToken, tenantA, cleanup)

      // Create a registered user in Tenant B.
      const tenantBUserId = await createUserFixture(request, superToken, {
        email: otherTenantEmail,
        password: `Aa123!${suffix}`,
        organizationId: tenantB.organizationId,
        roles: [],
      })
      cleanup.unshift(() => deleteUserIfExists(request, superToken, tenantBUserId))

      // Seed the instance-wide existing-account notice throttle row for the Tenant B email.
      // When self-service onboarding is enabled, trigger it via the real public endpoint first.
      if (parseBooleanToken(process.env.SELF_SERVICE_ONBOARDING_ENABLED ?? '') === true) {
        const signupRes = await request.post(`${resolvedBaseUrl}/api/onboarding/onboarding`, {
          headers: { 'content-type': 'application/json' },
          data: {
            email: otherTenantEmail,
            firstName: 'Probe',
            lastName: 'User',
            organizationName: 'Probe Org',
            termsAccepted: true,
            marketingConsent: false,
          },
        })
        expect(signupRes.status()).toBe(200)
      }

      // Guarantee the notice row exists even when SELF_SERVICE_ONBOARDING_ENABLED is not enabled.
      const noticeRowId = await withClient(async (client) => {
        const existing = await client.query<{ id: string }>(
          'select id from onboarding_existing_account_notices where email_hash = any($1::text[])',
          [otherTenantHashCandidates],
        )
        if (existing.rows[0]?.id) {
          return existing.rows[0].id
        }
        const insertedId = randomUUID()
        await client.query(
          `insert into onboarding_existing_account_notices
            (id, email_hash, last_notice_sent_at, created_at, updated_at)
           values ($1, $2, now(), now(), now())`,
          [insertedId, otherTenantEmailHash],
        )
        return insertedId
      })
      cleanup.unshift(() =>
        withClient((client) =>
          client.query(
            'delete from onboarding_existing_account_notices where id = $1 or email_hash = any($2::text[])',
            [noticeRowId, otherTenantHashCandidates],
          ),
        ),
      )

      // Seed one onboarding_requests row in Tenant A and one in Tenant B.
      const tenantARequestId = await insertOnboardingRequestFixture(
        {
          email: tenantAEmail,
          tenantId: tenantA.tenantId,
          organizationId: tenantA.organizationId,
        },
        cleanup,
      )
      const tenantBRequestId = await insertOnboardingRequestFixture(
        {
          email: otherTenantEmail,
          tenantId: tenantB.tenantId,
          organizationId: tenantB.organizationId,
          userId: tenantBUserId,
        },
        cleanup,
      )

      // (a) Preview in Tenant A for otherTenantEmail vs unregisteredEmail must be identical.
      const previewRegisteredRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
        token: operatorAToken,
        data: {
          organizationId: tenantA.organizationId,
          mode: 'hard_delete',
          target: {
            verifiedIdentifiers: [{ kind: 'email', value: otherTenantEmail }],
          },
        },
      })
      expect(previewRegisteredRes.status()).toBe(200)
      const previewRegistered = await readJsonSafe<ErasurePreviewResponse>(previewRegisteredRes)

      const previewUnregisteredRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
        token: operatorAToken,
        data: {
          organizationId: tenantA.organizationId,
          mode: 'hard_delete',
          target: {
            verifiedIdentifiers: [{ kind: 'email', value: unregisteredEmail }],
          },
        },
      })
      expect(previewUnregisteredRes.status()).toBe(200)
      const previewUnregistered = await readJsonSafe<ErasurePreviewResponse>(previewUnregisteredRes)

      expect(previewRegistered).toBeTruthy()
      expect(previewUnregistered).toBeTruthy()
      expect(previewRegistered!.canApply).toBe(previewUnregistered!.canApply)
      expect(previewRegistered!.blockers).toEqual(previewUnregistered!.blockers)
      expect(previewRegistered!.totals).toEqual(previewUnregistered!.totals)
      expect(previewRegistered!.totals.deleted).toBe(0)
      expect(previewRegistered!.totals.blockers).toBe(0)
      expect(previewRegistered!.classes).toEqual(previewUnregistered!.classes)
      expect(previewRegistered!.classes).toContainEqual(
        expect.objectContaining({ classId: 'onboarding.requests', deleted: 0 }),
      )
      expect(
        previewRegistered!.classes.some((entry) => entry.classId === 'onboarding.existing_account_notices'),
        'onboarding.existing_account_notices must not be part of tenant erasure preview',
      ).toBe(false)
      expect(
        previewRegistered!.classes.flatMap((entry) => entry.tableBreakdown).some(
          (entry) => entry.table === 'onboarding_existing_account_notices',
        ),
        'onboarding_existing_account_notices must not appear in tableBreakdown',
      ).toBe(false)

      // Even executing an erasure in Tenant A for otherTenantEmail must complete without touching the notice throttle row or Tenant B request.
      if (previewRegistered!.canApply) {
        const submitOtherRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
          token: operatorAToken,
          data: {
            organizationId: tenantA.organizationId,
            mode: 'hard_delete',
            target: {
              verifiedIdentifiers: [{ kind: 'email', value: otherTenantEmail }],
            },
            planHash: previewRegistered!.planHash,
            confirmationText: previewRegistered!.confirmationPhrase,
            reasonCode: 'dsr_art17_request',
            ticketRef: `DSR-OTHER-${suffix}`,
          },
        })
        expect(submitOtherRes.status()).toBe(202)
        const otherRunId = (await readJsonSafe<{ runId: string }>(submitOtherRes))!.runId
        cleanup.unshift(() => cleanupDataExitRun(otherRunId))
        await drainIntegrationQueue('data-exit-run')
        await waitForRunCompleted(request, operatorAToken, otherRunId)
      }

      await withClient(async (client) => {
        const noticeAfter = await client.query<{ id: string }>(
          'select id from onboarding_existing_account_notices where id = $1',
          [noticeRowId],
        )
        expect(noticeAfter.rowCount, 'existing-account notice throttle row must remain intact').toBe(1)

        const tenantBReqAfter = await client.query<{ id: string }>(
          'select id from onboarding_requests where id = $1',
          [tenantBRequestId],
        )
        expect(tenantBReqAfter.rowCount, 'Tenant B onboarding_request must remain intact').toBe(1)
      })

      // (b) Tenant-scoped OnboardingRequest erasure in Tenant A still works normally.
      const previewLocalRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
        token: operatorAToken,
        data: {
          organizationId: tenantA.organizationId,
          mode: 'hard_delete',
          target: {
            verifiedIdentifiers: [{ kind: 'email', value: tenantAEmail }],
          },
        },
      })
      expect(previewLocalRes.status()).toBe(200)
      const previewLocal = await readJsonSafe<ErasurePreviewResponse>(previewLocalRes)
      expect(previewLocal?.canApply).toBe(true)
      expect(previewLocal?.classes).toContainEqual(
        expect.objectContaining({
          classId: 'onboarding.requests',
          deleted: 1,
          tableBreakdown: [{ table: 'onboarding_requests', action: 'delete', count: 1 }],
        }),
      )

      const submitLocalRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
        token: operatorAToken,
        data: {
          organizationId: tenantA.organizationId,
          mode: 'hard_delete',
          target: {
            verifiedIdentifiers: [{ kind: 'email', value: tenantAEmail }],
          },
          planHash: previewLocal!.planHash,
          confirmationText: previewLocal!.confirmationPhrase,
          reasonCode: 'dsr_art17_request',
          ticketRef: `DSR-LOCAL-${suffix}`,
        },
      })
      expect(submitLocalRes.status()).toBe(202)
      const localRunId = (await readJsonSafe<{ runId: string }>(submitLocalRes))!.runId
      cleanup.unshift(() => cleanupDataExitRun(localRunId))

      await drainIntegrationQueue('data-exit-run')
      await waitForRunCompleted(request, operatorAToken, localRunId)

      await withClient(async (client) => {
        const tenantAReqAfter = await client.query<{ id: string }>(
          'select id from onboarding_requests where id = $1',
          [tenantARequestId],
        )
        expect(tenantAReqAfter.rowCount, 'Tenant A onboarding_request must be erased').toBe(0)

        const tenantBReqAfter = await client.query<{ id: string }>(
          'select id from onboarding_requests where id = $1',
          [tenantBRequestId],
        )
        expect(tenantBReqAfter.rowCount, 'Tenant B onboarding_request must remain untouched').toBe(1)

        const noticeAfter = await client.query<{ id: string }>(
          'select id from onboarding_existing_account_notices where id = $1',
          [noticeRowId],
        )
        expect(noticeAfter.rowCount, 'existing-account notice row must remain untouched').toBe(1)
      })
    } finally {
      for (const task of cleanup) {
        await task().catch(() => undefined)
      }
    }
  })
})

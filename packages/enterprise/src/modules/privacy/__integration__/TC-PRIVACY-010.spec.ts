import { randomUUID } from 'node:crypto'
import type { AwilixContainer } from 'awilix'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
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
import {
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { withNextRuntime } from '@open-mercato/core/helpers/integration/nextRuntime'
import {
  OPTIMISTIC_LOCK_HEADER_NAME,
  OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY } from '../lib/constants'
import type { PrivacyRetentionRunnerService } from '../lib/retentionRunnerService'

export const integrationMeta = {
  dependsOnModules: ['privacy', 'audit_logs', 'auth', 'directory', 'configs'],
}

test.describe.configure({ timeout: 90_000 })

const ACTION_LOG_SETTING_KEY = 'audit_logs.retention.actionLogDays'

async function withContainer<T>(run: (container: AwilixContainer) => Promise<T>): Promise<T> {
  return withNextRuntime(async () => {
    const { bootstrapFromAppRoot } = await importFromAppRuntime<
      typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    >('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    await bootstrapFromAppRoot(resolveAppRoot())
    const { createRequestContainer } = await importFromAppRuntime<
      typeof import('@open-mercato/shared/lib/di/container')
    >('@open-mercato/shared/lib/di/container')
    const container = await createRequestContainer()
    try {
      return await run(container)
    } finally {
      await container.dispose()
    }
  })
}

async function createIsolatedTenantFixture(
  request: APIRequestContext,
  superToken: string,
  cleanup: Array<() => Promise<unknown>>,
): Promise<{ tenantId: string; orgId: string }> {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const createdTenant = await apiRequest(request, 'POST', '/api/directory/tenants', {
    token: superToken,
    data: { name: `QA Privacy TC010 ${suffix}` },
  })
  expect(createdTenant.status()).toBe(201)
  const tenantId = expectId((await readJsonSafe<{ id?: string }>(createdTenant))?.id, 'tenant id')

  cleanup.unshift(async () => {
    await withClient(async (client) => {
      await client.query('delete from privacy_request_events where tenant_id = $1', [tenantId])
      await client.query('delete from privacy_request_actions where tenant_id = $1', [tenantId])
      await client.query('delete from privacy_requests where tenant_id = $1', [tenantId])
      await client.query('delete from privacy_governance_operations where tenant_id = $1', [tenantId])
      await client.query('delete from privacy_governance_plans where tenant_id = $1', [tenantId])
      await client.query('delete from action_logs where tenant_id = $1', [tenantId])
      await client.query('delete from module_configs where tenant_id = $1', [tenantId])
    }).catch(() => undefined)
    await deleteGeneralEntityIfExists(request, superToken, '/api/directory/tenants', tenantId)
  })

  const orgId = await createOrganizationFixture(request, superToken, {
    name: `QA Privacy TC010 Org ${suffix}`,
    tenantId,
  })
  cleanup.unshift(() => deleteOrganizationIfExists(request, superToken, orgId))
  return { tenantId, orgId }
}

async function createTenantRetentionAdmin(
  request: APIRequestContext,
  superToken: string,
  tenantId: string,
  orgId: string,
  cleanup: Array<() => Promise<unknown>>,
  extraFeatures: string[] = [],
): Promise<{ token: string; userId: string }> {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const roleId = await createRoleFixture(request, superToken, {
    name: `qa_privacy_tc010_${suffix}`,
    tenantId,
  })
  cleanup.unshift(() => deleteRoleIfExists(request, superToken, roleId))
  await setRoleAclFeatures(request, superToken, {
    roleId,
    features: ['privacy.retention.manage', ...extraFeatures],
    organizations: null,
  })

  const email = `qa-privacy-tc010-${suffix}@example.com`
  const password = `Aa1!${randomUUID()}`
  const userId = await createUserFixture(request, superToken, {
    email,
    password,
    organizationId: orgId,
    roles: [roleId],
  })
  cleanup.unshift(() => deleteUserIfExists(request, superToken, userId))
  const token = await getAuthToken(request, email, password)
  return { token, userId }
}

async function seedActionLogRow(input: {
  tenantId: string
  organizationId: string
  commandId: string
  daysAgo: number
  executionState?: string
}): Promise<string> {
  const id = randomUUID()
  await withClient((client) =>
    client.query(
      `insert into action_logs (id, tenant_id, organization_id, command_id, action_label, execution_state, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, now() - ($7::int * interval '1 day'), now() - ($7::int * interval '1 day'))`,
      [id, input.tenantId, input.organizationId, input.commandId, `Seed ${input.commandId}`, input.executionState ?? 'done', input.daysAgo],
    ),
  )
  return id
}

test('TC-PRIVACY-010: action-log retention enforces 90-day floor, prunes expired ordinary logs in batches, preserves DSR evidence and other tenants, and logs privacy.retention.run', async ({
  request,
}) => {
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const tenantA = await createIsolatedTenantFixture(request, superToken, cleanup)
    const tenantB = await createIsolatedTenantFixture(request, superToken, cleanup)
    const adminA = await createTenantRetentionAdmin(request, superToken, tenantA.tenantId, tenantA.orgId, cleanup)

    // 1. 90-day floor enforced on settings API for positive values; 0 disables retention for the tenant
    for (const belowFloor of [89, 30, 1]) {
      const rejectRes = await apiRequest(request, 'PUT', '/api/privacy/settings', {
        token: adminA.token,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION },
        data: { days: { [ACTION_LOG_SETTING_KEY]: belowFloor } },
      })
      expect(rejectRes.status()).toBe(422)
    }

    const optOffRes = await apiRequest(request, 'PUT', '/api/privacy/settings', {
      token: adminA.token,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION },
      data: { days: { [ACTION_LOG_SETTING_KEY]: 0 } },
    })
    expect(optOffRes.status()).toBe(200)
    const optOffBody = (await optOffRes.json()) as { updatedAt: string | null }
    expect(optOffBody.updatedAt).toBeTruthy()

    // 2. Seed expired ordinary logs, recent ordinary logs, expired DSR evidence logs, and foreign tenant logs
    const oldOrdinaryIds: string[] = []
    for (let i = 0; i < 5; i += 1) {
      oldOrdinaryIds.push(
        await seedActionLogRow({
          tenantId: tenantA.tenantId,
          organizationId: tenantA.orgId,
          commandId: 'customers.people.update',
          daysAgo: 120 + i,
        }),
      )
    }

    const recentOrdinaryIds = [
      await seedActionLogRow({
        tenantId: tenantA.tenantId,
        organizationId: tenantA.orgId,
        commandId: 'customers.people.update',
        daysAgo: 30,
      }),
      await seedActionLogRow({
        tenantId: tenantA.tenantId,
        organizationId: tenantA.orgId,
        commandId: 'sales.orders.update',
        daysAgo: 60,
      }),
    ]

    const dsrEvidenceIds = [
      await seedActionLogRow({
        tenantId: tenantA.tenantId,
        organizationId: tenantA.orgId,
        commandId: 'privacy.requests.close',
        daysAgo: 150,
      }),
      await seedActionLogRow({
        tenantId: tenantA.tenantId,
        organizationId: tenantA.orgId,
        commandId: 'data_exit.subject.export',
        daysAgo: 150,
      }),
      await seedActionLogRow({
        tenantId: tenantA.tenantId,
        organizationId: tenantA.orgId,
        commandId: 'data_exit.subject_erasure.completed',
        daysAgo: 150,
      }),
    ]

    const tenantBOldId = await seedActionLogRow({
      tenantId: tenantB.tenantId,
      organizationId: tenantB.orgId,
      commandId: 'customers.people.update',
      daysAgo: 150,
    })

    // 3. Explicit 0 opt-off skips expired logs in preview, then setting 90 counts ONLY the 5 expired ordinary Tenant A rows
    const optOffPreviewRes = await apiRequest(request, 'POST', '/api/privacy/retention/preview', {
      token: adminA.token,
      data: {},
    })
    expect(optOffPreviewRes.status()).toBe(200)
    const optOffPreview = (await optOffPreviewRes.json()) as {
      classes: Array<{ classId: string; days: number | null; deleted: number; anonymized: number; status: string }>
    }
    expect(optOffPreview.classes.find((c) => c.classId === 'audit_logs.action_logs')).toMatchObject({
      classId: 'audit_logs.action_logs',
      days: null,
      status: 'unset',
      deleted: 0,
      anonymized: 0,
    })

    const saveRes = await apiRequest(request, 'PUT', '/api/privacy/settings', {
      token: adminA.token,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: optOffBody.updatedAt! },
      data: { days: { [ACTION_LOG_SETTING_KEY]: 90 } },
    })
    expect(saveRes.status()).toBe(200)

    const previewRes = await apiRequest(request, 'POST', '/api/privacy/retention/preview', {
      token: adminA.token,
      data: {},
    })
    expect(previewRes.status()).toBe(200)
    const preview = (await previewRes.json()) as {
      planHash: string
      canApply: boolean
      classes: Array<{ classId: string; days: number | null; deleted: number; anonymized: number; status: string }>
      totals: { deleted: number; anonymized: number }
    }
    expect(preview.canApply).toBe(true)
    const auditPreview = preview.classes.find((c) => c.classId === 'audit_logs.action_logs')
    expect(auditPreview).toMatchObject({
      classId: 'audit_logs.action_logs',
      days: 90,
      status: 'active',
      deleted: 5,
      anonymized: 0,
    })

    const beforeApplyCount = await withClient((client) =>
      client.query<{ count: number }>('select count(*)::int as count from action_logs where id = any($1::uuid[])', [
        oldOrdinaryIds,
      ]),
    )
    expect(beforeApplyCount.rows[0]?.count).toBe(5)

    // 4. Apply -> 202 queued -> ensure execution completes (worker or direct executeOperation)
    const applyRes = await apiRequest(request, 'POST', '/api/privacy/retention/apply', {
      token: adminA.token,
      data: { planHash: preview.planHash },
    })
    expect(applyRes.status()).toBe(202)
    const { operationId } = (await applyRes.json()) as { operationId: string; status: string }

    await withContainer(async (container) => {
      const runner = container.resolve<PrivacyRetentionRunnerService>(PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY)
      const outcome = await runner.executeOperation(operationId)
      if (outcome.status !== 'completed') {
        // Live background worker may have claimed the lease; wait for completion
        const deadline = Date.now() + 15_000
        while (Date.now() < deadline) {
          const check = await apiRequest(request, 'GET', `/api/privacy/operations/${operationId}`, {
            token: adminA.token,
          })
          const body = (await check.json()) as { status?: string }
          if (body.status === 'completed') break
          await new Promise((r) => setTimeout(r, 200))
        }
      }
    })

    // 5. Status API reports exact counts
    const statusRes = await apiRequest(request, 'GET', `/api/privacy/operations/${operationId}`, {
      token: adminA.token,
    })
    expect(statusRes.status()).toBe(200)
    const statusBody = (await statusRes.json()) as {
      operationId: string
      status: string
      unresolvedStores: unknown[]
      counts: {
        classes: Record<string, { deleted: number; anonymized: number; batches: number; done: boolean }>
        totals: { deleted: number; anonymized: number }
      }
    }
    expect(statusBody.status).toBe('completed')
    expect(statusBody.unresolvedStores).toEqual([])
    expect(statusBody.counts.classes['audit_logs.action_logs']).toMatchObject({
      deleted: 5,
      anonymized: 0,
      done: true,
    })
    expect(statusBody.counts.classes['audit_logs.action_logs'].batches).toBeGreaterThanOrEqual(1)
    expect(statusBody.counts.totals.deleted).toBe(5)

    // 6. Verify DB state: old ordinary deleted, recent + DSR evidence + other tenant preserved, 1 privacy.retention.run logged
    await withClient(async (client) => {
      const oldRemaining = await client.query<{ id: string }>(
        'select id from action_logs where id = any($1::uuid[])',
        [oldOrdinaryIds],
      )
      expect(oldRemaining.rows).toHaveLength(0)

      const recentRemaining = await client.query<{ id: string }>(
        'select id from action_logs where id = any($1::uuid[])',
        [recentOrdinaryIds],
      )
      expect(recentRemaining.rows).toHaveLength(2)

      const dsrRemaining = await client.query<{ id: string; command_id: string }>(
        'select id, command_id from action_logs where id = any($1::uuid[]) order by command_id asc',
        [dsrEvidenceIds],
      )
      expect(dsrRemaining.rows.map((r) => r.command_id).sort()).toEqual([
        'data_exit.subject.export',
        'data_exit.subject_erasure.completed',
        'privacy.requests.close',
      ])

      const tenantBRemaining = await client.query<{ id: string }>(
        'select id from action_logs where id = $1',
        [tenantBOldId],
      )
      expect(tenantBRemaining.rows).toHaveLength(1)
    })

    // Decrypt and verify the single privacy.retention.run action-log entry via actionLogService
    const retentionRunLogs = await withContainer(async (container) => {
      const actionLogService = container.resolve<{
        list: (query: Record<string, unknown>) => Promise<{
          items: Array<{
            id: string
            commandId?: string
            resourceId?: string | null
            organizationId?: string | null
            contextJson?: Record<string, unknown> | null
          }>
        }>
      }>('actionLogService')
      const { items } = await actionLogService.list({
        tenantId: tenantA.tenantId,
        resourceKind: 'privacy.retention_operation',
      })
      return items.filter((entry) => entry.commandId === 'privacy.retention.run')
    })
    expect(retentionRunLogs).toHaveLength(1)
    expect(retentionRunLogs[0].resourceId).toBe(operationId)
    expect(retentionRunLogs[0].organizationId).toBeNull()
    expect(retentionRunLogs[0].contextJson).toMatchObject({
      operationId,
      status: 'completed',
      totals: expect.objectContaining({ deleted: 5, anonymized: 0 }),
    })

    // 7. Re-running when nothing more is expired writes no additional privacy.retention.run entry
    const preview2 = (await (
      await apiRequest(request, 'POST', '/api/privacy/retention/preview', { token: adminA.token, data: {} })
    ).json()) as { planHash: string; totals: { deleted: number } }
    expect(preview2.totals.deleted).toBe(0)
    const apply2 = (await (
      await apiRequest(request, 'POST', '/api/privacy/retention/apply', {
        token: adminA.token,
        data: { planHash: preview2.planHash },
      })
    ).json()) as { operationId: string }
    await withContainer(async (container) => {
      const runner = container.resolve<PrivacyRetentionRunnerService>(PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY)
      const outcome = await runner.executeOperation(apply2.operationId)
      if (outcome.status !== 'completed') {
        const deadline = Date.now() + 15_000
        while (Date.now() < deadline) {
          const check = await apiRequest(request, 'GET', `/api/privacy/operations/${apply2.operationId}`, {
            token: adminA.token,
          })
          const body = (await check.json()) as { status?: string }
          if (body.status === 'completed') break
          await new Promise((r) => setTimeout(r, 200))
        }
      }
    })
    const runLogsAfterSecond = await withContainer(async (container) => {
      const actionLogService = container.resolve<{
        list: (query: Record<string, unknown>) => Promise<{ items: Array<{ commandId?: string }> }>
      }>('actionLogService')
      const { items } = await actionLogService.list({
        tenantId: tenantA.tenantId,
        resourceKind: 'privacy.retention_operation',
      })
      return items.filter((entry) => entry.commandId === 'privacy.retention.run')
    })
    expect(runLogsAfterSecond).toHaveLength(1)

    // 8. Verify multi-page owner-driven batching deterministically (5 expired rows with batchLimit: 2 => 3 batches)
    const pagedIds: string[] = []
    for (let i = 0; i < 5; i += 1) {
      pagedIds.push(
        await seedActionLogRow({
          tenantId: tenantA.tenantId,
          organizationId: tenantA.orgId,
          commandId: 'customers.people.update',
          daysAgo: 130 + i,
        }),
      )
    }
    const pagedOpId = randomUUID()
    const pagedPolicySnapshot = {
      tenantId: tenantA.tenantId,
      settingsUpdatedAt: null,
      classes: [
        {
          classId: 'audit_logs.action_logs',
          moduleId: 'audit_logs',
          handler: 'auditLogsPrivacyHandler',
          settingKey: ACTION_LOG_SETTING_KEY,
          minDays: 90,
          days: 90,
        },
      ],
    }
    await withClient((client) =>
      client.query(
        `insert into privacy_governance_operations
           (id, kind, trigger_source, tenant_id, plan_digest, status, policy_snapshot_json)
         values ($1, 'retention', 'scheduled', $2, 'tc010-paged-digest', 'queued', $3::jsonb)`,
        [pagedOpId, tenantA.tenantId, JSON.stringify(pagedPolicySnapshot)],
      ),
    )
    await withContainer(async (container) => {
      const runner = container.resolve<PrivacyRetentionRunnerService>(PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY)
      const pagedOutcome = await runner.executeOperation(pagedOpId, { batchLimit: 2 })
      expect(pagedOutcome.status).toBe('completed')
      expect(pagedOutcome.counts?.classes['audit_logs.action_logs']).toMatchObject({
        deleted: 5,
        anonymized: 0,
        batches: 3,
        done: true,
      })
    })
    const pagedRemaining = await withClient((client) =>
      client.query<{ id: string }>('select id from action_logs where id = any($1::uuid[])', [pagedIds]),
    )
    expect(pagedRemaining.rows).toHaveLength(0)
  } finally {
    for (const step of cleanup) await step().catch(() => undefined)
  }
})

test('TC-PRIVACY-010: defense-in-depth 90-day floor protects logs < 90 days even on tampered config, and preserves separate privacy request evidence', async ({
  request,
}) => {
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const tenant = await createIsolatedTenantFixture(request, superToken, cleanup)
    const admin = await createTenantRetentionAdmin(
      request,
      superToken,
      tenant.tenantId,
      tenant.orgId,
      cleanup,
      ['privacy.requests.view', 'privacy.requests.intake'],
    )

    // Configure 90 days, then tamper module_configs directly below the floor (30 days)
    const saveRes = await apiRequest(request, 'PUT', '/api/privacy/settings', {
      token: admin.token,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION },
      data: { days: { [ACTION_LOG_SETTING_KEY]: 90 } },
    })
    expect(saveRes.status()).toBe(200)

    await withClient((client) =>
      client.query(
        `update module_configs set value_json = '30'::jsonb
         where tenant_id = $1 and module_id = 'audit_logs' and name = 'retention.actionLogDays'`,
        [tenant.tenantId],
      ),
    )

    // Seed 45-day ordinary log (must be protected by 90-day floor!), 120-day ordinary log (must be pruned), and a privacy request case
    const log45Days = await seedActionLogRow({
      tenantId: tenant.tenantId,
      organizationId: tenant.orgId,
      commandId: 'customers.people.update',
      daysAgo: 45,
    })
    const log120Days = await seedActionLogRow({
      tenantId: tenant.tenantId,
      organizationId: tenant.orgId,
      commandId: 'customers.people.update',
      daysAgo: 120,
    })

    const intakeRes = await apiRequest(request, 'POST', '/api/privacy/requests', {
      token: admin.token,
      headers: { 'Idempotency-Key': randomUUID() },
      data: { requestedRight: 'access_export', controllerReference: `TC010-${randomUUID().slice(0, 8)}` },
    })
    expect(intakeRes.status()).toBe(201)
    const { id: privacyRequestId } = (await intakeRes.json()) as { id: string }

    const preview = (await (
      await apiRequest(request, 'POST', '/api/privacy/retention/preview', { token: admin.token, data: {} })
    ).json()) as {
      planHash: string
      classes: Array<{ classId: string; days: number | null; deleted: number }>
    }
    const auditClass = preview.classes.find((c) => c.classId === 'audit_logs.action_logs')
    expect(auditClass?.days).toBe(90)
    expect(auditClass?.deleted).toBe(1)

    const applyRes = await apiRequest(request, 'POST', '/api/privacy/retention/apply', {
      token: admin.token,
      data: { planHash: preview.planHash },
    })
    expect(applyRes.status()).toBe(202)
    const { operationId } = (await applyRes.json()) as { operationId: string }

    await withContainer(async (container) => {
      const runner = container.resolve<PrivacyRetentionRunnerService>(PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY)
      const outcome = await runner.executeOperation(operationId)
      if (outcome.status !== 'completed') {
        const deadline = Date.now() + 15_000
        while (Date.now() < deadline) {
          const check = await apiRequest(request, 'GET', `/api/privacy/operations/${operationId}`, {
            token: admin.token,
          })
          const body = (await check.json()) as { status?: string }
          if (body.status === 'completed') break
          await new Promise((r) => setTimeout(r, 200))
        }
      }
    })

    await withClient(async (client) => {
      expect((await client.query('select id from action_logs where id = $1', [log120Days])).rows).toHaveLength(0)
      expect((await client.query('select id from action_logs where id = $1', [log45Days])).rows).toHaveLength(1)
      expect((await client.query('select id from privacy_requests where id = $1', [privacyRequestId])).rows).toHaveLength(1)
    })
  } finally {
    for (const step of cleanup) await step().catch(() => undefined)
  }
})

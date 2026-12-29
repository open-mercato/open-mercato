import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  SCHEDULER_JOBS_PATH,
  SCHEDULER_TRIGGER_PATH,
  createScheduleJob,
  deleteScheduleJob,
} from './helpers/scheduler'

/**
 * TC-SCHED-014: Regression for #5385 — single-schedule routes (`GET /api/scheduler/jobs/[id]/executions`
 * and `POST /api/scheduler/trigger`) must evaluate the resolved `OrganizationScope` instead of comparing
 * only the static JWT `auth.orgId`.
 *
 * Verifies:
 * 1. A non-superadmin user with tenant-wide organization access (`organizations: null`) whose home org
 *    is `OrgA` can inspect durable executions and pass access checks on trigger for `SchedB` (owned by
 *    `OrgB`) both when switched to `OrgB` (`om_selected_org=<orgB>`) and under `All organizations`
 *    (`om_selected_org=__all__`).
 * 2. A restricted single-org user (`organizations: [OrgA]`) can access `SchedA` (authorized control),
 *    receives `422` (`organization_selection_invalid`, no enqueue) when forging `om_selected_org=<orgB>`
 *    on trigger while still getting `404` on executions, and receives `404` for `SchedB` on both
 *    executions and trigger under a valid selected (`om_selected_org=<orgA>`) or `om_selected_org=__all__`
 *    scope.
 */

const SCHEDULER_FEATURES = ['scheduler.jobs.view', 'scheduler.jobs.manage', 'scheduler.jobs.trigger']

type ActorFixture = {
  roleId: string
  userId: string
  token: string
}

async function createActor(
  request: APIRequestContext,
  superadminToken: string,
  input: {
    tenantId: string
    homeOrganizationId: string
    organizations: string[] | null
    stamp: string
    label: string
  },
): Promise<ActorFixture> {
  let roleId: string | null = null
  let userId: string | null = null
  try {
    roleId = await createRoleFixture(request, superadminToken, {
      name: `sched-scope-${input.label}-${input.stamp}`,
      tenantId: input.tenantId,
    })
    await setRoleAclFeatures(request, superadminToken, {
      roleId,
      features: SCHEDULER_FEATURES,
      organizations: input.organizations,
    })
    const email = `sched-scope-${input.label}-${input.stamp}@test.invalid`
    const password = 'QaValid1!Pass'
    userId = await createUserFixture(request, superadminToken, {
      email,
      password,
      organizationId: input.homeOrganizationId,
      roles: [roleId],
    })
    const token = await getAuthToken(request, email, password)
    return { roleId, userId, token }
  } catch (error) {
    await deleteUserIfExists(request, superadminToken, userId)
    await deleteRoleIfExists(request, superadminToken, roleId)
    throw error
  }
}

async function expectAuthorizedExecutionsResponse(
  response: Awaited<ReturnType<typeof apiRequest>>,
  contextLabel: string,
): Promise<void> {
  const allowedStatuses = process.env.QUEUE_STRATEGY === 'async' ? [200] : [200, 400]
  expect(allowedStatuses, `${contextLabel} should pass access checks`).toContain(response.status())
  const body = await readJsonSafe<{ items?: unknown[]; code?: string }>(response)
  expect(Array.isArray(body?.items), `${contextLabel} should include an items array`).toBe(true)
  if (response.status() === 400) {
    expect(
      body?.code,
      `${contextLabel} 400 must be the post-access local-strategy gate, not a validation error`,
    ).toBe('history_unavailable_for_strategy')
  }
}

async function expectAuthorizedTriggerResponse(
  response: Awaited<ReturnType<typeof apiRequest>>,
  contextLabel: string,
): Promise<void> {
  const allowedStatuses = process.env.QUEUE_STRATEGY === 'async' ? [200] : [200, 400]
  expect(allowedStatuses, `${contextLabel} should pass access checks (never 403/404)`).toContain(response.status())
  const body = await readJsonSafe<{ ok?: boolean; error?: string }>(response)
  if (response.status() === 200) {
    expect(body?.ok, `${contextLabel} 200 should report ok=true`).toBe(true)
  } else {
    expect(
      body?.error ?? '',
      `${contextLabel} 400 must be the post-access async-strategy gate`,
    ).toMatch(/async/i)
  }
}

async function cleanupActor(
  request: APIRequestContext,
  superadminToken: string,
  actor: ActorFixture | null,
): Promise<void> {
  if (!actor) return
  await deleteUserIfExists(request, superadminToken, actor.userId)
  await deleteRoleIfExists(request, superadminToken, actor.roleId)
}

test.describe('TC-SCHED-014: single-route scheduler scope follows resolved OrganizationScope (#5385)', () => {
  test('allows non-home and All-organizations access for tenant-wide actor while denying restricted single-org actor', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId: orgAId } = getTokenContext(adminToken)
    expect(tenantId.length).toBeGreaterThan(0)
    expect(orgAId.length).toBeGreaterThan(0)

    const stamp = `${Date.now()}`
    let orgBId: string | null = null
    let orgBCreator: ActorFixture | null = null
    let multiOrgActor: ActorFixture | null = null
    let restrictedOrgAActor: ActorFixture | null = null
    let schedAId: string | null = null
    let schedBId: string | null = null

    try {
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA SCHED 5385 Org B ${stamp}`,
        tenantId,
      })

      orgBCreator = await createActor(request, superadminToken, {
        tenantId,
        homeOrganizationId: orgBId,
        organizations: [orgBId],
        stamp,
        label: 'orgb-creator',
      })
      multiOrgActor = await createActor(request, superadminToken, {
        tenantId,
        homeOrganizationId: orgAId,
        organizations: null,
        stamp,
        label: 'all-orgs',
      })
      restrictedOrgAActor = await createActor(request, superadminToken, {
        tenantId,
        homeOrganizationId: orgAId,
        organizations: [orgAId],
        stamp,
        label: 'orga-only',
      })

      schedAId = await createScheduleJob(request, restrictedOrgAActor.token, {
        name: `QA 5385 Sched A ${stamp}`,
        scopeType: 'organization',
      })
      schedBId = await createScheduleJob(request, orgBCreator.token, {
        name: `QA 5385 Sched B ${stamp}`,
        scopeType: 'organization',
      })

      const resolvedSchedAId = schedAId
      const resolvedSchedBId = schedBId
      const resolvedOrgBId = orgBId
      const multiToken = multiOrgActor.token
      const restrictedToken = restrictedOrgAActor.token

      await withCredentialIsolatedRequest(async (isolated) => {
        // 1. Multi-org user (home OrgA) switched to OrgB can read OrgB executions & pass trigger access check.
        const execOrgB = await apiRequest(
          isolated,
          'GET',
          `${SCHEDULER_JOBS_PATH}/${encodeURIComponent(resolvedSchedBId)}/executions?view=durable`,
          {
            token: multiToken,
            headers: { cookie: `om_selected_org=${encodeURIComponent(resolvedOrgBId)}` },
          },
        )
        await expectAuthorizedExecutionsResponse(execOrgB, 'switched OrgB executions')

        const triggerOrgB = await apiRequest(isolated, 'POST', SCHEDULER_TRIGGER_PATH, {
          token: multiToken,
          headers: { cookie: `om_selected_org=${encodeURIComponent(resolvedOrgBId)}` },
          data: { id: resolvedSchedBId },
        })
        await expectAuthorizedTriggerResponse(triggerOrgB, 'switched OrgB trigger')

        // 2. Multi-org user under "All organizations" can also access OrgB executions & trigger.
        const execAllOrgs = await apiRequest(
          isolated,
          'GET',
          `${SCHEDULER_JOBS_PATH}/${encodeURIComponent(resolvedSchedBId)}/executions?view=durable`,
          {
            token: multiToken,
            headers: { cookie: 'om_selected_org=__all__' },
          },
        )
        await expectAuthorizedExecutionsResponse(execAllOrgs, 'All-organizations executions')

        const triggerAllOrgs = await apiRequest(isolated, 'POST', SCHEDULER_TRIGGER_PATH, {
          token: multiToken,
          headers: { cookie: 'om_selected_org=__all__' },
          data: { id: resolvedSchedBId },
        })
        await expectAuthorizedTriggerResponse(triggerAllOrgs, 'All-organizations trigger')

        // 3. Authorized control: restricted OrgA user can access OrgA's schedule executions.
        const execOwn = await apiRequest(
          isolated,
          'GET',
          `${SCHEDULER_JOBS_PATH}/${encodeURIComponent(resolvedSchedAId)}/executions?view=durable`,
          { token: restrictedToken },
        )
        await expectAuthorizedExecutionsResponse(execOwn, 'restricted OrgA user own executions')

        // 4a. Negative control: forging a forbidden concrete org selection (`OrgB`) is rejected
        // fail-closed on trigger with 422 (`organization_selection_invalid`, no enqueue) and
        // returns 404 on executions.
        const forgedOrgBCookie = `om_selected_org=${encodeURIComponent(resolvedOrgBId)}`
        const deniedExecForged = await apiRequest(
          isolated,
          'GET',
          `${SCHEDULER_JOBS_PATH}/${encodeURIComponent(resolvedSchedBId)}/executions?view=durable`,
          {
            token: restrictedToken,
            headers: { cookie: forgedOrgBCookie },
          },
        )
        expect(deniedExecForged.status(), `restricted OrgA user must get 404 on OrgB executions (${forgedOrgBCookie})`).toBe(404)

        const deniedTriggerForged = await apiRequest(isolated, 'POST', SCHEDULER_TRIGGER_PATH, {
          token: restrictedToken,
          headers: { cookie: forgedOrgBCookie },
          data: { id: resolvedSchedBId },
        })
        expect(
          deniedTriggerForged.status(),
          `restricted OrgA user must get 422 on OrgB trigger with forged concrete selection (${forgedOrgBCookie})`,
        ).toBe(422)
        const forgedTriggerBody = await readJsonSafe<{ code?: string; ok?: boolean; jobId?: string }>(deniedTriggerForged)
        expect(forgedTriggerBody?.code).toBe('organization_selection_invalid')
        expect(forgedTriggerBody?.ok).toBeUndefined()
        expect(forgedTriggerBody?.jobId).toBeUndefined()

        // 4b. Negative control: under a valid selected org (`OrgA`) or canonical All-organizations
        // scope (`__all__`), a foreign `OrgB` schedule answers 404 on both executions and trigger.
        for (const cookie of [`om_selected_org=${encodeURIComponent(orgAId)}`, 'om_selected_org=__all__']) {
          const deniedExec = await apiRequest(
            isolated,
            'GET',
            `${SCHEDULER_JOBS_PATH}/${encodeURIComponent(resolvedSchedBId)}/executions?view=durable`,
            {
              token: restrictedToken,
              headers: { cookie },
            },
          )
          expect(deniedExec.status(), `restricted OrgA user must get 404 on OrgB executions (${cookie})`).toBe(404)

          const deniedTrigger = await apiRequest(isolated, 'POST', SCHEDULER_TRIGGER_PATH, {
            token: restrictedToken,
            headers: { cookie },
            data: { id: resolvedSchedBId },
          })
          expect(deniedTrigger.status(), `restricted OrgA user must get 404 on OrgB trigger (${cookie})`).toBe(404)
        }
      })
    } finally {
      await deleteScheduleJob(request, superadminToken, schedAId).catch(() => undefined)
      await deleteScheduleJob(request, superadminToken, schedBId).catch(() => undefined)
      await cleanupActor(request, superadminToken, restrictedOrgAActor)
      await cleanupActor(request, superadminToken, multiOrgActor)
      await cleanupActor(request, superadminToken, orgBCreator)
      await deleteOrganizationIfExists(request, superadminToken, orgBId)
    }
  })
})

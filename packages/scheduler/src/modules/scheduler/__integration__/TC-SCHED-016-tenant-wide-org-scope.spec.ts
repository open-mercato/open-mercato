import { randomInt } from 'node:crypto'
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
  getScheduleJobById,
} from './helpers/scheduler'

/**
 * TC-SCHED-016: Regression coverage for #13945 — mutating (update/disable, delete) and
 * manually triggering a tenant-wide schedule (`scopeType: 'tenant'`, `organizationId: null`)
 * requires access to all organizations.
 *
 * Verifies:
 * (a) An admin limited to Org A gets 403 on update/disable, delete, and manual run of a
 *     tenant-wide schedule (including with a forged `om_selected_org=__all__` cookie), while
 *     read access remains unchanged.
 * (b) The org-limited admin still gets 403 on update/disable and delete of an Org B schedule
 *     (and 404 on manual run), while able to manage Org A's own schedule.
 * (c) A non-superadmin with access to all organizations (`organizations: null`) can still
 *     update/disable, manually run, and delete tenant-wide schedules.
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
      name: `sched-13945-${input.label}-${input.stamp}`,
      tenantId: input.tenantId,
    })
    await setRoleAclFeatures(request, superadminToken, {
      roleId,
      features: SCHEDULER_FEATURES,
      organizations: input.organizations,
    })
    const email = `sched-13945-${input.label}-${input.stamp}@test.invalid`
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

async function cleanupActor(
  request: APIRequestContext,
  superadminToken: string,
  actor: ActorFixture | null,
): Promise<void> {
  if (!actor) return
  await deleteUserIfExists(request, superadminToken, actor.userId)
  await deleteRoleIfExists(request, superadminToken, actor.roleId)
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
    expect(body?.error ?? '', `${contextLabel} 400 must be the post-access async-strategy gate`).toMatch(/async/i)
  }
}

test.describe('TC-SCHED-016: tenant-wide schedule mutations require all-organization access (#13945)', () => {
  test('blocks org-limited admin with 403 on tenant-wide update/delete/trigger while keeping org controls and all-org admin working', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId: orgAId } = getTokenContext(adminToken)
    expect(tenantId.length).toBeGreaterThan(0)
    expect(orgAId.length).toBeGreaterThan(0)

    const stamp = `${Date.now()}-${randomInt(100_000)}`
    let orgBId: string | null = null
    let orgBCreator: ActorFixture | null = null
    let allOrgsActor: ActorFixture | null = null
    let restrictedOrgAActor: ActorFixture | null = null
    let tenantSchedId: string | null = null
    let orgASchedId: string | null = null
    let orgBSchedId: string | null = null

    try {
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA SCHED 13945 Org B ${stamp}`,
        tenantId,
      })

      orgBCreator = await createActor(request, superadminToken, {
        tenantId,
        homeOrganizationId: orgBId,
        organizations: [orgBId],
        stamp,
        label: 'orgb-creator',
      })
      allOrgsActor = await createActor(request, superadminToken, {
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

      tenantSchedId = await createScheduleJob(request, allOrgsActor.token, {
        name: `QA 13945 Tenant Sched ${stamp}`,
        scopeType: 'tenant',
        isEnabled: true,
      })
      orgASchedId = await createScheduleJob(request, restrictedOrgAActor.token, {
        name: `QA 13945 OrgA Sched ${stamp}`,
        scopeType: 'organization',
        isEnabled: true,
      })
      orgBSchedId = await createScheduleJob(request, orgBCreator.token, {
        name: `QA 13945 OrgB Sched ${stamp}`,
        scopeType: 'organization',
        isEnabled: true,
      })

      const resolvedTenantSchedId = tenantSchedId
      const resolvedOrgASchedId = orgASchedId
      const resolvedOrgBSchedId = orgBSchedId
      const restrictedToken = restrictedOrgAActor.token
      const allOrgsToken = allOrgsActor.token

      await withCredentialIsolatedRequest(async (isolated) => {
        // (a) Org-limited admin gets 403 on update/disable, delete, and manual trigger of tenant-wide schedule.
        for (const extraHeaders of [undefined, { cookie: 'om_selected_org=__all__' }]) {
          const label = extraHeaders ? 'forged __all__' : 'default org'

          const disableTenantRes = await apiRequest(isolated, 'PUT', SCHEDULER_JOBS_PATH, {
            token: restrictedToken,
            headers: extraHeaders,
            data: { id: resolvedTenantSchedId, isEnabled: false },
          })
          expect(
            disableTenantRes.status(),
            `org-limited admin PUT tenant-wide schedule (${label}) must return 403`,
          ).toBe(403)

          const deleteTenantRes = await apiRequest(isolated, 'DELETE', SCHEDULER_JOBS_PATH, {
            token: restrictedToken,
            headers: extraHeaders,
            data: { id: resolvedTenantSchedId },
          })
          expect(
            deleteTenantRes.status(),
            `org-limited admin DELETE tenant-wide schedule (${label}) must return 403`,
          ).toBe(403)

          const triggerTenantRes = await apiRequest(isolated, 'POST', SCHEDULER_TRIGGER_PATH, {
            token: restrictedToken,
            headers: extraHeaders,
            data: { id: resolvedTenantSchedId },
          })
          expect(
            triggerTenantRes.status(),
            `org-limited admin POST /trigger tenant-wide schedule (${label}) must return 403`,
          ).toBe(403)
        }

        // Tenant-wide schedule must still exist and remain enabled; read access stays intact.
        const stillActive = await getScheduleJobById(isolated, restrictedToken, resolvedTenantSchedId)
        expect(stillActive, 'tenant-wide schedule must remain readable and undeleted').not.toBeNull()
        expect(stillActive?.isEnabled, 'tenant-wide schedule must remain enabled after rejected disable').toBe(true)

        // (b) Controls: org-limited admin still gets 403 on Org B update/delete (404 on trigger), and 200 on Org A.
        const disableOrgBRes = await apiRequest(isolated, 'PUT', SCHEDULER_JOBS_PATH, {
          token: restrictedToken,
          data: { id: resolvedOrgBSchedId, isEnabled: false },
        })
        expect(disableOrgBRes.status(), 'org-limited admin PUT Org B schedule must return 403').toBe(403)

        const deleteOrgBRes = await apiRequest(isolated, 'DELETE', SCHEDULER_JOBS_PATH, {
          token: restrictedToken,
          data: { id: resolvedOrgBSchedId },
        })
        expect(deleteOrgBRes.status(), 'org-limited admin DELETE Org B schedule must return 403').toBe(403)

        const triggerOrgBRes = await apiRequest(isolated, 'POST', SCHEDULER_TRIGGER_PATH, {
          token: restrictedToken,
          data: { id: resolvedOrgBSchedId },
        })
        expect(triggerOrgBRes.status(), 'org-limited admin POST /trigger Org B schedule must return 404').toBe(404)

        const disableOwnOrgRes = await apiRequest(isolated, 'PUT', SCHEDULER_JOBS_PATH, {
          token: restrictedToken,
          data: { id: resolvedOrgASchedId, isEnabled: false },
        })
        expect(disableOwnOrgRes.status(), 'org-limited admin PUT own Org A schedule should succeed').toBe(200)

        // (c) All-organizations non-superadmin (home org, non-home Org B, and __all__) and superadmin
        // can trigger, update/disable, and delete tenant-wide schedules.
        const resolvedOrgBId = orgBId!
        const triggerAllOrgsHome = await apiRequest(isolated, 'POST', SCHEDULER_TRIGGER_PATH, {
          token: allOrgsToken,
          data: { id: resolvedTenantSchedId },
        })
        await expectAuthorizedTriggerResponse(triggerAllOrgsHome, 'all-org admin (home org) trigger tenant-wide')

        const triggerAllOrgsSwitched = await apiRequest(isolated, 'POST', SCHEDULER_TRIGGER_PATH, {
          token: allOrgsToken,
          headers: { cookie: `om_selected_org=${encodeURIComponent(resolvedOrgBId)}` },
          data: { id: resolvedTenantSchedId },
        })
        await expectAuthorizedTriggerResponse(triggerAllOrgsSwitched, 'all-org admin (switched Org B) trigger tenant-wide')

        const triggerAllOrgsCookie = await apiRequest(isolated, 'POST', SCHEDULER_TRIGGER_PATH, {
          token: allOrgsToken,
          headers: { cookie: 'om_selected_org=__all__' },
          data: { id: resolvedTenantSchedId },
        })
        await expectAuthorizedTriggerResponse(triggerAllOrgsCookie, 'all-org admin (__all__) trigger tenant-wide')

        const disableAllOrgsRes = await apiRequest(isolated, 'PUT', SCHEDULER_JOBS_PATH, {
          token: allOrgsToken,
          headers: { cookie: `om_selected_org=${encodeURIComponent(resolvedOrgBId)}` },
          data: { id: resolvedTenantSchedId, isEnabled: false },
        })
        expect(disableAllOrgsRes.status(), 'all-org admin PUT tenant-wide schedule (non-home Org B) should return 200').toBe(200)
        expect((await getScheduleJobById(isolated, allOrgsToken, resolvedTenantSchedId))?.isEnabled).toBe(false)

        const reenableSuperadminRes = await apiRequest(isolated, 'PUT', SCHEDULER_JOBS_PATH, {
          token: superadminToken,
          data: { id: resolvedTenantSchedId, isEnabled: true },
        })
        expect(reenableSuperadminRes.status(), 'superadmin PUT tenant-wide schedule should return 200').toBe(200)
        expect((await getScheduleJobById(isolated, superadminToken, resolvedTenantSchedId))?.isEnabled).toBe(true)

        const deleteAllOrgsRes = await apiRequest(isolated, 'DELETE', SCHEDULER_JOBS_PATH, {
          token: allOrgsToken,
          data: { id: resolvedTenantSchedId },
        })
        expect(deleteAllOrgsRes.status(), 'all-org admin DELETE tenant-wide schedule should return 200').toBe(200)
        expect(await getScheduleJobById(isolated, allOrgsToken, resolvedTenantSchedId)).toBeNull()
        tenantSchedId = null
      })
    } finally {
      await deleteScheduleJob(request, superadminToken, tenantSchedId)
      await deleteScheduleJob(request, superadminToken, orgASchedId)
      await deleteScheduleJob(request, superadminToken, orgBSchedId)
      await cleanupActor(request, superadminToken, restrictedOrgAActor)
      await cleanupActor(request, superadminToken, allOrgsActor)
      await cleanupActor(request, superadminToken, orgBCreator)
      await deleteOrganizationIfExists(request, superadminToken, orgBId)
    }
  })
})

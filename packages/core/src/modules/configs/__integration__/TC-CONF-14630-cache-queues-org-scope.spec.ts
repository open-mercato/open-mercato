import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { QUEUE_STATUS_TEST_QUEUE, cleanupTestJobs, openTestQueue, uniqueMarker } from './helpers/queueStatusFixtures'

export const integrationMeta = { dependsOnModules: ['auth', 'directory', 'configs', 'audit_logs'] }

/**
 * TC-CONF-14630: Tenant-wide cache access and selected-org scoping on queues-status
 * Source: issue #14630
 *
 * 1. An org-restricted admin granted cache/manage features only in Org B must get 403
 *    on POST /api/configs/cache, GET /api/configs/cache, and POST /api/configs/system-status.
 * 2. A tenant-wide admin (unrestricted org scope) still gets 200 on all three routes.
 * 3. GET /api/configs/queues-status evaluates `configs.queues_status.inspect_payloads`
 *    against the authorized selected organization rather than home `auth.orgId`, and
 *    GET /api/configs/queues-status/jobs records audit entries under that selected org
 *    without falling back to unauthorized home `auth.orgId`.
 */

type Cleanup = {
  superadminToken: string | null
  userIds: string[]
  roleIds: string[]
  organizationIds: string[]
  auditIds: string[]
}

function createCleanup(): Cleanup {
  return { superadminToken: null, userIds: [], roleIds: [], organizationIds: [], auditIds: [] }
}

async function createUserWithRoles(
  request: APIRequestContext,
  superadminToken: string,
  cleanup: Cleanup,
  input: { label: string; homeOrganizationId: string; roleIds: string[] },
): Promise<string> {
  const stamp = randomUUID()
  const email = `tc-conf-14630-${input.label}-${stamp}@example.com`
  const password = `Aa1!${randomBytes(16).toString('hex')}`
  const userId = await createUserFixture(request, superadminToken, {
    email,
    password,
    organizationId: input.homeOrganizationId,
    roles: input.roleIds,
  })
  cleanup.userIds.push(userId)
  return getAuthToken(request, email, password)
}

async function runCleanup(request: APIRequestContext, cleanup: Cleanup): Promise<void> {
  if (cleanup.auditIds.length > 0) {
    await withClient((client) =>
      client.query('delete from access_logs where id = any($1::uuid[])', [cleanup.auditIds]),
    ).catch(() => undefined)
  }
  for (const userId of cleanup.userIds) {
    await deleteUserIfExists(request, cleanup.superadminToken, userId)
  }
  for (const roleId of cleanup.roleIds) {
    await deleteRoleIfExists(request, cleanup.superadminToken, roleId)
  }
  for (const organizationId of cleanup.organizationIds) {
    await deleteOrganizationIfExists(request, cleanup.superadminToken, organizationId)
  }
}

test.describe('TC-CONF-14630: Configs cache tenant-wide scope and queues-status selected-org scope', () => {
  test('denies org-restricted admins on cache read/purge and allows tenant-wide admins', async ({ request }) => {
    const cleanup = createCleanup()
    try {
      const superadminToken = await getAuthToken(request, 'superadmin')
      cleanup.superadminToken = superadminToken
      const adminToken = await getAuthToken(request, 'admin')
      const { tenantId, organizationId: orgA } = getTokenContext(adminToken)

      const orgB = await createOrganizationFixture(request, superadminToken, {
        name: `TC-CONF-14630 Org B ${randomUUID()}`,
        tenantId,
      })
      cleanup.organizationIds.push(orgB)

      const cacheFeatures = ['configs.cache.view', 'configs.cache.manage', 'configs.manage']
      const restrictedRoleId = await createRoleFixture(request, superadminToken, {
        name: `tc-conf-14630-restricted-${randomUUID()}`,
        tenantId,
      })
      cleanup.roleIds.push(restrictedRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: restrictedRoleId,
        features: cacheFeatures,
        organizations: [orgB],
      })

      const restrictedToken = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'restricted',
        homeOrganizationId: orgB,
        roleIds: [restrictedRoleId],
      })

      const restrictedPurgeAll = await apiRequestWithSelectedOrg(request, 'POST', '/api/configs/cache', {
        token: restrictedToken,
        selectedOrgId: orgB,
        data: { action: 'purgeAll' },
      })
      expect(restrictedPurgeAll.status(), 'org-restricted admin must get 403 on POST /api/configs/cache purgeAll').toBe(403)

      const restrictedPurgeSegment = await apiRequestWithSelectedOrg(request, 'POST', '/api/configs/cache', {
        token: restrictedToken,
        selectedOrgId: orgB,
        data: { action: 'purgeSegment', segment: 'people' },
      })
      expect(restrictedPurgeSegment.status(), 'org-restricted admin must get 403 on POST /api/configs/cache purgeSegment').toBe(403)

      const restrictedGet = await apiRequestWithSelectedOrg(request, 'GET', '/api/configs/cache', {
        token: restrictedToken,
        selectedOrgId: orgB,
      })
      expect(restrictedGet.status(), 'org-restricted admin must get 403 on GET /api/configs/cache').toBe(403)

      const restrictedSystemPurge = await apiRequestWithSelectedOrg(request, 'POST', '/api/configs/system-status', {
        token: restrictedToken,
        selectedOrgId: orgB,
      })
      expect(restrictedSystemPurge.status(), 'org-restricted admin must get 403 on POST /api/configs/system-status').toBe(403)

      const tenantWideRoleId = await createRoleFixture(request, superadminToken, {
        name: `tc-conf-14630-tenantwide-${randomUUID()}`,
        tenantId,
      })
      cleanup.roleIds.push(tenantWideRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: tenantWideRoleId,
        features: cacheFeatures,
        organizations: null,
      })

      const tenantWideToken = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'tenantwide',
        homeOrganizationId: orgA,
        roleIds: [tenantWideRoleId],
      })

      const allowedGet = await apiRequestWithSelectedOrg(request, 'GET', '/api/configs/cache', {
        token: tenantWideToken,
        selectedOrgId: orgB,
      })
      expect(allowedGet.status(), 'tenant-wide admin must get 200 on GET /api/configs/cache').toBe(200)

      const allowedPurgeSegment = await apiRequestWithSelectedOrg(request, 'POST', '/api/configs/cache', {
        token: tenantWideToken,
        selectedOrgId: orgB,
        data: { action: 'purgeSegment', segment: 'people' },
      })
      expect(allowedPurgeSegment.status(), 'tenant-wide admin must get 200 on POST /api/configs/cache purgeSegment').toBe(200)

      const allowedPurgeAll = await apiRequestWithSelectedOrg(request, 'POST', '/api/configs/cache', {
        token: tenantWideToken,
        selectedOrgId: orgB,
        data: { action: 'purgeAll' },
      })
      expect(allowedPurgeAll.status(), 'tenant-wide admin must get 200 on POST /api/configs/cache purgeAll').toBe(200)

      const allowedSystemPurge = await apiRequestWithSelectedOrg(request, 'POST', '/api/configs/system-status', {
        token: tenantWideToken,
        selectedOrgId: orgB,
      })
      expect(allowedSystemPurge.status(), 'tenant-wide admin must get 200 on POST /api/configs/system-status').toBe(200)
    } finally {
      await runCleanup(request, cleanup)
    }
  })

  test('evaluates queues-status inspect_payloads and job-inspector audit org using the authorized selected organization', async ({ request }) => {
    const cleanup = createCleanup()
    const queue = openTestQueue()
    const jobType = uniqueMarker('tc-conf-14630-qs')
    let tenantIdForQueue: string | null = null

    try {
      const superadminToken = await getAuthToken(request, 'superadmin')
      cleanup.superadminToken = superadminToken
      const adminToken = await getAuthToken(request, 'admin')
      const { tenantId, organizationId: orgA } = getTokenContext(adminToken)
      tenantIdForQueue = tenantId

      const orgB = await createOrganizationFixture(request, superadminToken, {
        name: `TC-CONF-14630 Queues Org B ${randomUUID()}`,
        tenantId,
      })
      cleanup.organizationIds.push(orgB)

      // Scenario A: user has inspect_payloads in home Org A, but only view in Org B.
      const orgAInspectorRoleId = await createRoleFixture(request, superadminToken, {
        name: `tc-conf-14630-orga-inspect-${randomUUID()}`,
        tenantId,
      })
      cleanup.roleIds.push(orgAInspectorRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgAInspectorRoleId,
        features: ['configs.queues_status.view', 'configs.queues_status.inspect_payloads'],
        organizations: [orgA],
      })

      const orgBViewOnlyRoleId = await createRoleFixture(request, superadminToken, {
        name: `tc-conf-14630-orgb-view-${randomUUID()}`,
        tenantId,
      })
      cleanup.roleIds.push(orgBViewOnlyRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgBViewOnlyRoleId,
        features: ['configs.queues_status.view'],
        organizations: [orgB],
      })

      const splitUserToken = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'split-org',
        homeOrganizationId: orgA,
        roleIds: [orgAInspectorRoleId, orgBViewOnlyRoleId],
      })

      const statusOrgA = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/configs/queues-status?queue=${QUEUE_STATUS_TEST_QUEUE}`,
        { token: splitUserToken, selectedOrgId: orgA },
      )
      expect(statusOrgA.status()).toBe(200)
      const bodyOrgA = await readJsonSafe<{ canInspectPayloads?: boolean }>(statusOrgA)
      expect(bodyOrgA?.canInspectPayloads, 'selecting Org A should reflect inspect_payloads granted in Org A').toBe(true)

      const statusOrgB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/configs/queues-status?queue=${QUEUE_STATUS_TEST_QUEUE}`,
        { token: splitUserToken, selectedOrgId: orgB },
      )
      expect(statusOrgB.status()).toBe(200)
      const bodyOrgB = await readJsonSafe<{ canInspectPayloads?: boolean }>(statusOrgB)
      expect(
        bodyOrgB?.canInspectPayloads,
        'selecting Org B must NOT bleed inspect_payloads from home Org A',
      ).toBe(false)

      const splitInspectorOrgBDenied = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/configs/queues-status/jobs?queue=${QUEUE_STATUS_TEST_QUEUE}&type=${encodeURIComponent(jobType)}&limit=5`,
        { token: splitUserToken, selectedOrgId: orgB },
      )
      expect(
        splitInspectorOrgBDenied.status(),
        'selecting Org B (view-only) must be denied with 403 on jobs inspector',
      ).toBe(403)

      // Scenario B: user's home org is Org A (unauthorized), while Org B grants view + inspect_payloads.
      const orgBInspectorRoleId = await createRoleFixture(request, superadminToken, {
        name: `tc-conf-14630-orgb-inspect-${randomUUID()}`,
        tenantId,
      })
      cleanup.roleIds.push(orgBInspectorRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgBInspectorRoleId,
        features: ['configs.queues_status.view', 'configs.queues_status.inspect_payloads', 'audit_logs.view_self'],
        organizations: [orgB],
      })

      const orgBOnlyToken = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'orgb-only',
        homeOrganizationId: orgA,
        roleIds: [orgBInspectorRoleId],
      })

      const orgBStatus = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/configs/queues-status?queue=${QUEUE_STATUS_TEST_QUEUE}`,
        { token: orgBOnlyToken, selectedOrgId: orgB },
      )
      expect(orgBStatus.status()).toBe(200)
      const orgBStatusBody = await readJsonSafe<{ canInspectPayloads?: boolean }>(orgBStatus)
      expect(
        orgBStatusBody?.canInspectPayloads,
        'selecting authorized Org B must reflect inspect_payloads even when home Org A lacks it',
      ).toBe(true)

      const orgADeniedStatus = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/configs/queues-status?queue=${QUEUE_STATUS_TEST_QUEUE}`,
        { token: orgBOnlyToken, selectedOrgId: orgA },
      )
      expect(orgADeniedStatus.status(), 'selecting unauthorized home Org A must be rejected with 422').toBe(422)
      expect(await readJsonSafe<{ code?: string }>(orgADeniedStatus)).toMatchObject({
        code: 'organization_selection_invalid',
      })

      const jobId = await queue.enqueue(
        { tenantId, organizationId: orgB, jobType, note: 'org-b-job' },
        { delayMs: 600_000 },
      )

      const inspectOrgB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/configs/queues-status/jobs?queue=${QUEUE_STATUS_TEST_QUEUE}&type=${encodeURIComponent(jobType)}&limit=5`,
        { token: orgBOnlyToken, selectedOrgId: orgB },
      )
      expect(inspectOrgB.status()).toBe(200)
      const inspectedBody = await readJsonSafe<{ jobs: Array<{ id: string }> }>(inspectOrgB)
      expect(inspectedBody?.jobs.map((job) => job.id)).toContain(jobId)

      const inspectOrgADenied = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/configs/queues-status/jobs?queue=${QUEUE_STATUS_TEST_QUEUE}&type=${encodeURIComponent(jobType)}&limit=5`,
        { token: orgBOnlyToken, selectedOrgId: orgA },
      )
      expect(inspectOrgADenied.status(), 'selecting unauthorized home Org A on jobs inspector must be rejected with 422').toBe(422)
      expect(await readJsonSafe<{ code?: string }>(inspectOrgADenied)).toMatchObject({
        code: 'organization_selection_invalid',
      })

      const auditResponse = await apiRequestWithSelectedOrg(
        request,
        'GET',
        '/api/audit_logs/audit-logs/access?resourceKind=queue.job&accessType=configs.queues_status.inspect_payloads&pageSize=50',
        { token: orgBOnlyToken, selectedOrgId: orgB },
      )
      expect(auditResponse.status()).toBe(200)
      const auditItems = (await readJsonSafe<{
        items: Array<{ id: string; organizationId: string | null; context: Record<string, unknown> | null }>
      }>(auditResponse))?.items ?? []
      const matchedAudit = auditItems.find((item) => item.context?.type === jobType)
      expect(matchedAudit, 'job inspection audit row must be logged under selected Org B').toBeDefined()
      expect(matchedAudit?.organizationId).toBe(orgB)
      if (matchedAudit?.id) cleanup.auditIds.push(matchedAudit.id)

      // Also verify an unauthenticated request (from an isolated cookie jar) fails with 401.
      const anonStatus = await withCredentialIsolatedRequest(async (isolatedRequest) => {
        const anon = await isolatedRequest.get('/api/configs/cache')
        return anon.status()
      })
      expect(anonStatus).toBe(401)
    } finally {
      try {
        if (tenantIdForQueue) {
          await cleanupTestJobs(queue, [tenantIdForQueue], [jobType])
        }
      } finally {
        await runCleanup(request, cleanup)
      }
    }
  })
})

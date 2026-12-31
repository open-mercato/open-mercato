import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
  setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  cancelWorkflowInstanceIfExists,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
  pollWorkflowInstance,
  startWorkflowInstanceFixture,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

export const integrationMeta = { dependsOnModules: ['workflows', 'api_keys', 'customers'] }

/**
 * TC-WF-13909 [P0]: CALL_API honors a user's personal ACL for both features and organizations (#13909).
 *
 * Scenarios verified:
 * 1. Feature restriction: a user holding a broad role (`workflows.*`, `customers.people.view`) who is
 *    restricted via `PUT /api/auth/users/acl` to `['workflows.*']` receives 403 directly on
 *    `GET /api/customers/people` AND their workflow `CALL_API GET /api/customers/people` fails with 403
 *    without leaking records, while `CALL_API GET /api/workflows/definitions?pageSize=1` still succeeds.
 * 2. No personal ACL control: a user holding the exact same broad role without a `UserAcl` succeeds
 *    both directly and via `CALL_API GET /api/customers/people?pageSize=1`.
 * 3. Organization restriction: a user holding a multi-org role who starts a workflow in `orgB`
 *    and is then restricted via `PUT /api/auth/users/acl` to `organizations: [orgA]` cannot reach
 *    `orgB` directly AND their workflow `CALL_API` in `orgB` fails with 403, while `CALL_API` in
 *    their allowed `orgA` still completes.
 */

type InstanceDetail = {
  id?: string
  status?: string
  currentStepId?: string
  errorMessage?: string | null
  context?: Record<string, unknown>
}

function buildAutoCallApiDefinition(workflowId: string, name: string, endpoint: string) {
  return {
    workflowId,
    workflowName: name,
    version: 1,
    enabled: true,
    definition: {
      steps: [
        { stepId: 'start', stepName: 'Start', stepType: 'START' },
        { stepId: 'end', stepName: 'End', stepType: 'END' },
      ],
      transitions: [
        {
          transitionId: 'start-to-end',
          fromStepId: 'start',
          toStepId: 'end',
          trigger: 'auto',
          activities: [
            {
              activityId: 'call_api',
              activityName: 'Call API',
              activityType: 'CALL_API',
              config: { endpoint, method: 'GET' },
              retryPolicy: { maxAttempts: 1, initialIntervalMs: 0, backoffCoefficient: 1, maxIntervalMs: 0 },
            },
          ],
        },
      ],
    },
  }
}

async function waitForSettledInstance(
  request: APIRequestContext,
  token: string,
  instanceId: string,
): Promise<InstanceDetail> {
  await pollWorkflowInstance(
    request,
    token,
    instanceId,
    (instance) => instance.status === 'COMPLETED' || instance.status === 'FAILED',
    { timeoutMs: 30_000 },
  )
  const response = await apiRequest(
    request,
    'GET',
    `/api/workflows/instances/${encodeURIComponent(instanceId)}`,
    { token },
  )
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ data?: InstanceDetail }>(response)
  return body?.data ?? {}
}

test.describe('TC-WF-13909: CALL_API enforces per-user personal ACL restrictions', () => {
  test('enforces personal ACL feature cap while keeping unrestricted users and allowed routes working', async ({ request }) => {
    test.setTimeout(120_000)

    const stamp = randomUUID()
    const password = `QaCallApiAcl1!${stamp}`
    const definitionIds: string[] = []
    const instanceIds: string[] = []

    await withCredentialIsolatedRequest(async (provisioning) => {
      const superadminToken = await getAuthToken(provisioning, 'superadmin')
      const { tenantId, organizationId } = getTokenScope(superadminToken)
      let strongRoleId: string | null = null
      let restrictedUserId: string | null = null
      let unrestrictedUserId: string | null = null

      try {
        strongRoleId = await createRoleFixture(provisioning, superadminToken, {
          name: `qa-wf-13909-strong-${stamp}`,
          tenantId,
        })
        await setRoleAclFeatures(provisioning, superadminToken, {
          roleId: strongRoleId,
          features: ['workflows.*', 'customers.people.view'],
          organizations: null,
        })

        const restrictedEmail = `qa-wf-13909-restricted-${stamp}@example.test`
        const unrestrictedEmail = `qa-wf-13909-unrestricted-${stamp}@example.test`
        restrictedUserId = await createUserFixture(provisioning, superadminToken, {
          email: restrictedEmail,
          password,
          organizationId,
          roles: [strongRoleId],
          name: 'QA 13909 Restricted',
        })
        unrestrictedUserId = await createUserFixture(provisioning, superadminToken, {
          email: unrestrictedEmail,
          password,
          organizationId,
          roles: [strongRoleId],
          name: 'QA 13909 Unrestricted',
        })

        // Restrict the first user via personal ACL to workflows.* only (drops customers.people.view).
        await setUserAclVisibility(provisioning, superadminToken, {
          userId: restrictedUserId,
          features: ['workflows.*'],
          organizations: null,
        })

        const restrictedToken = await getAuthToken(request, restrictedEmail, password)
        const unrestrictedToken = await getAuthToken(request, unrestrictedEmail, password)

        // Direct API controls: restricted user gets 403, unrestricted user gets 200.
        const restrictedDirect = await apiRequest(request, 'GET', '/api/customers/people?pageSize=1', {
          token: restrictedToken,
        })
        expect(restrictedDirect.status(), 'direct GET /api/customers/people must return 403 for restricted user').toBe(403)

        const unrestrictedDirect = await apiRequest(request, 'GET', '/api/customers/people?pageSize=1', {
          token: unrestrictedToken,
        })
        expect(unrestrictedDirect.status(), 'direct GET /api/customers/people must return 200 for unrestricted user').toBe(200)

        // 1. Restricted user CALL_API -> disallowed GET /api/customers/people must fail with 403.
        const deniedWorkflowId = `qa-wf-13909-denied-${stamp}`
        const deniedDefId = await createWorkflowDefinitionFixture(
          request,
          restrictedToken,
          buildAutoCallApiDefinition(
            deniedWorkflowId,
            `QA 13909 Denied People ${stamp}`,
            '{{env.APP_URL}}/api/customers/people?pageSize=1',
          ),
        )
        definitionIds.push(deniedDefId)

        const deniedInstanceId = await startWorkflowInstanceFixture(request, restrictedToken, {
          workflowId: deniedWorkflowId,
          initialContext: {},
        })
        instanceIds.push(deniedInstanceId)

        const deniedDetail = await waitForSettledInstance(request, restrictedToken, deniedInstanceId)
        expect(deniedDetail.status, 'CALL_API to disallowed route must FAIL for restricted user').toBe('FAILED')
        expect(deniedDetail.errorMessage ?? '', 'failure must report HTTP 403').toContain('403')
        expect(deniedDetail.context?.['Call API'], 'disallowed CALL_API must not write customer list to context').toBeUndefined()

        // 2. Restricted user CALL_API -> allowed GET /api/workflows/definitions?pageSize=1 must still complete.
        const allowedWorkflowId = `qa-wf-13909-allowed-${stamp}`
        const allowedDefId = await createWorkflowDefinitionFixture(
          request,
          restrictedToken,
          buildAutoCallApiDefinition(
            allowedWorkflowId,
            `QA 13909 Allowed Defs ${stamp}`,
            '{{env.APP_URL}}/api/workflows/definitions?pageSize=1',
          ),
        )
        definitionIds.push(allowedDefId)

        const allowedInstanceId = await startWorkflowInstanceFixture(request, restrictedToken, {
          workflowId: allowedWorkflowId,
          initialContext: {},
        })
        instanceIds.push(allowedInstanceId)

        const allowedDetail = await waitForSettledInstance(request, restrictedToken, allowedInstanceId)
        expect(
          allowedDetail.status,
          `CALL_API to allowed route must COMPLETE (error=${allowedDetail.errorMessage ?? 'none'})`,
        ).toBe('COMPLETED')

        // 3. Unrestricted user (no personal ACL) CALL_API -> GET /api/customers/people?pageSize=1 still succeeds.
        const controlWorkflowId = `qa-wf-13909-control-${stamp}`
        const controlDefId = await createWorkflowDefinitionFixture(
          request,
          unrestrictedToken,
          buildAutoCallApiDefinition(
            controlWorkflowId,
            `QA 13909 Unrestricted Control ${stamp}`,
            '{{env.APP_URL}}/api/customers/people?pageSize=1',
          ),
        )
        definitionIds.push(controlDefId)

        const controlInstanceId = await startWorkflowInstanceFixture(request, unrestrictedToken, {
          workflowId: controlWorkflowId,
          initialContext: {},
        })
        instanceIds.push(controlInstanceId)

        const controlDetail = await waitForSettledInstance(request, unrestrictedToken, controlInstanceId)
        expect(
          controlDetail.status,
          `unrestricted user CALL_API must COMPLETE (error=${controlDetail.errorMessage ?? 'none'})`,
        ).toBe('COMPLETED')
        const callApiOutput = controlDetail.context?.['Call API'] as { status?: number; body?: { items?: unknown[] } } | undefined
        expect(callApiOutput?.status).toBe(200)
        expect(Array.isArray(callApiOutput?.body?.items)).toBe(true)
      } finally {
        for (const id of instanceIds) await cancelWorkflowInstanceIfExists(provisioning, superadminToken, id)
        for (const id of definitionIds) await deleteWorkflowDefinitionIfExists(provisioning, superadminToken, id)
        await deleteUserIfExists(provisioning, superadminToken, restrictedUserId)
        await deleteUserIfExists(provisioning, superadminToken, unrestrictedUserId)
        await deleteRoleIfExists(provisioning, superadminToken, strongRoleId)
      }
    })
  })

  test('enforces personal ACL organization restriction on CALL_API while allowing the permitted organization', async ({ request }) => {
    test.setTimeout(120_000)

    const stamp = randomUUID()
    const password = `QaCallApiOrg1!${stamp}`

    await withCredentialIsolatedRequest(async (provisioning) => {
      const superadminToken = await getAuthToken(provisioning, 'superadmin')
      const { tenantId, organizationId: orgA } = getTokenScope(superadminToken)
      let orgB: string | null = null
      let roleId: string | null = null
      let userId: string | null = null
      let advancerUserId: string | null = null
      let orgBDefId: string | null = null
      let orgBInstanceId: string | null = null
      let orgADefId: string | null = null
      let orgAInstanceId: string | null = null

      try {
        orgB = await createOrganizationFixture(provisioning, superadminToken, {
          tenantId,
          name: `QA 13909 Org B ${stamp}`,
        })
        roleId = await createRoleFixture(provisioning, superadminToken, {
          name: `qa-wf-13909-org-${stamp}`,
          tenantId,
        })
        // Role grants workflows.* across all tenant organizations.
        await setRoleAclFeatures(provisioning, superadminToken, {
          roleId,
          features: ['workflows.*'],
          organizations: null,
        })

        const email = `qa-wf-13909-org-restricted-${stamp}@example.test`
        userId = await createUserFixture(provisioning, superadminToken, {
          email,
          password,
          organizationId: orgB,
          roles: [roleId],
          name: 'QA 13909 Org Restricted',
        })
        const advancerEmail = `qa-wf-13909-org-advancer-${stamp}@example.test`
        advancerUserId = await createUserFixture(provisioning, superadminToken, {
          email: advancerEmail,
          password,
          organizationId: orgA,
          roles: [roleId],
          name: 'QA 13909 Org Advancer',
        })
        const userToken = await getAuthToken(request, email, password)
        const advancerToken = await getAuthToken(request, advancerEmail, password)

        // While unrestricted, the user creates and starts a manual-transition workflow in orgB.
        const orgBWorkflowId = `qa-wf-13909-orgb-${stamp}`
        const orgBDefRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/workflows/definitions', {
          token: userToken,
          selectedOrgId: orgB,
          data: {
            workflowId: orgBWorkflowId,
            workflowName: `QA 13909 OrgB CALL_API ${stamp}`,
            version: 1,
            enabled: true,
            definition: {
              steps: [
                { stepId: 'start', stepName: 'Start', stepType: 'START' },
                { stepId: 'end', stepName: 'End', stepType: 'END' },
              ],
              transitions: [
                {
                  transitionId: 'start-to-end',
                  fromStepId: 'start',
                  toStepId: 'end',
                  trigger: 'manual',
                  activities: [
                    {
                      activityId: 'call_api_orgb',
                      activityName: 'Call API Org B',
                      activityType: 'CALL_API',
                      config: { endpoint: '{{env.APP_URL}}/api/workflows/definitions?pageSize=1', method: 'GET' },
                      retryPolicy: { maxAttempts: 1, initialIntervalMs: 0, backoffCoefficient: 1, maxIntervalMs: 0 },
                    },
                  ],
                },
              ],
            },
          },
        })
        expect(orgBDefRes.status(), 'creating workflow definition in orgB before restriction should return 201').toBe(201)
        const orgBDefBody = await readJsonSafe<{ data?: { id?: string } }>(orgBDefRes)
        orgBDefId = expectId(orgBDefBody?.data?.id, 'orgB definition id')

        const orgBStartRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/workflows/instances', {
          token: userToken,
          selectedOrgId: orgB,
          data: { workflowId: orgBWorkflowId, initialContext: {} },
        })
        expect(orgBStartRes.status(), 'starting workflow in orgB before restriction should return 201').toBe(201)
        const orgBStartBody = await readJsonSafe<{ data?: { instance?: { id?: string } } }>(orgBStartRes)
        orgBInstanceId = expectId(orgBStartBody?.data?.instance?.id, 'orgB instance id')

        // Wait until the instance settles in RUNNING at start.
        const runningCheck = await apiRequestWithSelectedOrg(
          provisioning,
          'GET',
          `/api/workflows/instances/${encodeURIComponent(orgBInstanceId)}`,
          { token: superadminToken, selectedOrgId: orgB },
        )
        expect(runningCheck.status()).toBe(200)

        // Now restrict the user's personal ACL to orgA only (excluding orgB).
        await setUserAclVisibility(provisioning, superadminToken, {
          userId,
          features: ['workflows.*'],
          organizations: [orgA],
        })

        // Direct API control: user can no longer read orgB's workflow definition.
        const directOrgBRead = await apiRequestWithSelectedOrg(
          request,
          'GET',
          `/api/workflows/definitions/${encodeURIComponent(orgBDefId)}`,
          { token: userToken, selectedOrgId: orgB },
        )
        expect([403, 404], 'direct read of orgB definition must be denied after org restriction').toContain(directOrgBRead.status())

        // A non-superadmin multi-org actor (home orgA, acting in orgB) advances the orgB
        // instance: CALL_API still executes as the initiating user (restricted to orgA) -> 403.
        const advanceRes = await apiRequestWithSelectedOrg(
          request,
          'POST',
          `/api/workflows/instances/${encodeURIComponent(orgBInstanceId)}/advance`,
          { token: advancerToken, selectedOrgId: orgB, data: {} },
        )
        const advanceBody = await readJsonSafe<{ error?: string; reason?: string }>(advanceRes)
        expect(advanceRes.status(), `advancing orgB CALL_API must fail with 400 transition failure (body=${JSON.stringify(advanceBody)})`).toBe(400)
        expect(advanceBody?.reason ?? '', 'transition failure reason must report HTTP 403').toContain('403')

        const afterAdvanceRes = await apiRequestWithSelectedOrg(
          provisioning,
          'GET',
          `/api/workflows/instances/${encodeURIComponent(orgBInstanceId)}`,
          { token: superadminToken, selectedOrgId: orgB },
        )
        expect(afterAdvanceRes.status()).toBe(200)
        const afterAdvance = await readJsonSafe<{ data?: InstanceDetail }>(afterAdvanceRes)
        expect(afterAdvance?.data?.status).not.toBe('COMPLETED')
        expect(afterAdvance?.data?.context?.['Call API Org B']).toBeUndefined()

        // Positive control: the same org-restricted user can still execute CALL_API in their allowed orgA.
        const orgAWorkflowId = `qa-wf-13909-orga-${stamp}`
        const orgADefRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/workflows/definitions', {
          token: userToken,
          selectedOrgId: orgA,
          data: buildAutoCallApiDefinition(
            orgAWorkflowId,
            `QA 13909 OrgA Allowed ${stamp}`,
            '{{env.APP_URL}}/api/workflows/definitions?pageSize=1',
          ),
        })
        expect(orgADefRes.status(), 'creating workflow definition in allowed orgA should return 201').toBe(201)
        const orgADefBody = await readJsonSafe<{ data?: { id?: string } }>(orgADefRes)
        orgADefId = expectId(orgADefBody?.data?.id, 'orgA definition id')

        const orgAStartRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/workflows/instances', {
          token: userToken,
          selectedOrgId: orgA,
          data: { workflowId: orgAWorkflowId, initialContext: {} },
        })
        expect(orgAStartRes.status(), 'starting workflow in allowed orgA should return 201').toBe(201)
        const orgAStartBody = await readJsonSafe<{ data?: { instance?: { id?: string } } }>(orgAStartRes)
        orgAInstanceId = expectId(orgAStartBody?.data?.instance?.id, 'orgA instance id')

        const orgADetail = await waitForSettledInstance(provisioning, superadminToken, orgAInstanceId)
        expect(
          orgADetail.status,
          `CALL_API in allowed orgA must COMPLETE (error=${orgADetail.errorMessage ?? 'none'})`,
        ).toBe('COMPLETED')
      } finally {
        if (orgB && orgBInstanceId) {
          await apiRequestWithSelectedOrg(
            provisioning,
            'POST',
            `/api/workflows/instances/${encodeURIComponent(orgBInstanceId)}/cancel`,
            { token: superadminToken, selectedOrgId: orgB },
          ).catch(() => undefined)
        }
        if (orgB && orgBDefId) {
          await apiRequestWithSelectedOrg(
            provisioning,
            'DELETE',
            `/api/workflows/definitions/${encodeURIComponent(orgBDefId)}`,
            { token: superadminToken, selectedOrgId: orgB },
          ).catch(() => undefined)
        }
        await cancelWorkflowInstanceIfExists(provisioning, superadminToken, orgAInstanceId)
        await deleteWorkflowDefinitionIfExists(provisioning, superadminToken, orgADefId)
        await deleteUserIfExists(provisioning, superadminToken, userId)
        await deleteUserIfExists(provisioning, superadminToken, advancerUserId)
        await deleteRoleIfExists(provisioning, superadminToken, roleId)
        await deleteOrganizationIfExists(provisioning, superadminToken, orgB)
      }
    })
  })
})

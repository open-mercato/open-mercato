import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

/**
 * TC-AGENT-13892 — Editing a single-agent process enforces workflow execution
 * grant & authorship rules (issue #13892).
 *
 * Covers:
 *  - Manager without granted features / grant_features swapping the agent while
 *    keeping the existing grant → 403 WORKFLOW_GRANT_FEATURE_REQUIRED, state unchanged.
 *  - Same manager omitting `grantedFeatures` while swapping agent → 403
 *    WORKFLOW_GRANT_FEATURE_REQUIRED, grant preserved and state unchanged.
 *  - Same manager changing execution settings (`onResult`) while keeping the
 *    existing grant → 403 WORKFLOW_GRANT_FEATURE_REQUIRED.
 *  - Same manager asking for a wider grant (control) → 403
 *    WORKFLOW_GRANT_FEATURE_REQUIRED.
 *  - Same edit directly via `PUT /api/workflows/definitions/{id}` (control) →
 *    403 WORKFLOW_GRANT_FEATURE_REQUIRED.
 *  - Same manager renaming the process (non-execution metadata edit) → 200,
 *    with both explicit `grantedFeatures` and omitted `grantedFeatures`.
 *  - Partial grant editor (holds `workflows.definitions.grant_features` and
 *    only one of the granted features) swapping the agent → 403
 *    WORKFLOW_GRANT_EXCEEDS_GRANTOR_FEATURES with missingFeatures.
 *  - Authorized grant editor (holds `workflows.definitions.grant_features` and
 *    all granted features) swapping the agent → 200, new agent stored and grant
 *    preserved.
 *  - Ungranted admin-authored single-agent process: non-author agent swap →
 *    403 WORKFLOW_EXECUTION_AUTHOR_REQUIRED; non-author rename → 200.
 */

export const integrationMeta = { dependsOnModules: ['workflows'] }

const PROCESSES_PATH = '/api/agent_orchestrator/processes'
const WORKFLOW_DEFINITIONS_PATH = '/api/workflows/definitions'
const GRANTED_FEATURES = ['customers.people.view', 'sales.orders.view']
const ORIGINAL_AGENT = { agentId: 'deals.health_check', onResult: { alwaysAsk: true as const } }
const SWAPPED_AGENT = { agentId: 'support.ticket_triage', onResult: { alwaysAsk: true as const } }

type ProcessDetail = {
  id: string
  name: string
  workflowId: string
  workflowMode: string
  singleAgent: { agentId: string; onResult: Record<string, unknown> } | null
  grantedFeatures: string[]
  enabled: boolean
}

type WorkflowDefinitionRecord = {
  id: string
  workflowId: string
  workflowName: string
  definition: Record<string, unknown>
  grantedFeatures?: string[] | null
  createdBy?: string | null
}

test('TC-AGENT-13892: single-agent process edits enforce workflow grant and authorship rules', async ({ request }) => {
  const admin = await getAuthToken(request, 'admin')
  const { tenantId, organizationId } = getTokenScope(admin)
  const stamp = randomUUID()
  const password = `QaProcessGrant1!${stamp}`
  const processIds: string[] = []

  const readProcess = async (id: string, token = admin): Promise<ProcessDetail> => {
    const res = await apiRequest(request, 'GET', `${PROCESSES_PATH}/${encodeURIComponent(id)}`, { token })
    expect(res.status(), 'process detail must be readable').toBe(200)
    const body = await readJsonSafe<{ definition?: ProcessDetail }>(res)
    expect(body?.definition, 'process detail payload').toBeTruthy()
    return body!.definition as ProcessDetail
  }

  const findWorkflowByWorkflowId = async (workflowId: string, token = admin): Promise<WorkflowDefinitionRecord> => {
    const res = await apiRequest(
      request,
      'GET',
      `${WORKFLOW_DEFINITIONS_PATH}?workflowId=${encodeURIComponent(workflowId)}`,
      { token },
    )
    expect(res.status(), 'workflow definition list must be readable').toBe(200)
    const body = await readJsonSafe<{ data?: WorkflowDefinitionRecord[] }>(res)
    const found = body?.data?.find((item) => item.workflowId === workflowId)
    expect(found, `workflow definition ${workflowId} must exist`).toBeTruthy()
    return found!
  }

  await withCredentialIsolatedRequest(async (provisioning) => {
    const superadmin = await getAuthToken(provisioning, 'superadmin')
    const roleIds: string[] = []
    const userIds: string[] = []

    const makeActor = async (label: string, features: string[]) => {
      const roleName = `qa-proc-grant-${label}-${stamp}`
      const email = `${roleName}@example.test`
      const roleId = await createRoleFixture(provisioning, superadmin, { name: roleName, tenantId })
      roleIds.push(roleId)
      await setRoleAclFeatures(provisioning, superadmin, {
        roleId,
        features,
        organizations: [organizationId],
      })
      const userId = await createUserFixture(provisioning, superadmin, {
        email,
        password,
        organizationId,
        roles: [roleId],
      })
      userIds.push(userId)
      return getAuthToken(request, email, password)
    }

    try {
      const processFeatures = ['agent_orchestrator.processes.view', 'agent_orchestrator.processes.manage']
      const narrowManager = await makeActor('narrow', [
        ...processFeatures,
        'workflows.definitions.view',
        'workflows.definitions.edit',
      ])
      const partialGrantManager = await makeActor('partial', [
        ...processFeatures,
        'workflows.definitions.grant_features',
        'customers.people.view',
      ])
      const fullGrantManager = await makeActor('full', [
        ...processFeatures,
        'workflows.definitions.grant_features',
        ...GRANTED_FEATURES,
      ])

      // 1. Admin creates a granted single-agent process.
      const originalName = `TC-13892 granted ${stamp}`
      const created = await apiRequest(request, 'POST', PROCESSES_PATH, {
        token: admin,
        data: {
          name: originalName,
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
          grantedFeatures: GRANTED_FEATURES,
          triggers: [{ kind: 'manual' }],
          enabled: true,
        },
      })
      expect(created.status(), 'admin creates granted single-agent process').toBe(201)
      const grantedProcessId = expectId((await readJsonSafe<{ id?: string }>(created))?.id, 'granted process id')
      processIds.push(grantedProcessId)

      const before = await readProcess(grantedProcessId)
      expect(before.singleAgent?.agentId).toBe(ORIGINAL_AGENT.agentId)
      expect(before.grantedFeatures).toEqual(GRANTED_FEATURES)
      const workflowBefore = await findWorkflowByWorkflowId(before.workflowId)

      // 2. Narrow manager swaps agent while keeping the same grantedFeatures -> 403 WORKFLOW_GRANT_FEATURE_REQUIRED.
      const swapRes = await apiRequest(request, 'PUT', PROCESSES_PATH, {
        token: narrowManager,
        data: {
          id: grantedProcessId,
          name: `${originalName} swapped`,
          workflowMode: 'single_agent',
          singleAgent: SWAPPED_AGENT,
          grantedFeatures: GRANTED_FEATURES,
        },
      })
      expect(swapRes.status(), 'narrow manager cannot swap agent on granted process').toBe(403)
      expect(await readJsonSafe(swapRes)).toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })
      expect(await readProcess(grantedProcessId)).toMatchObject({
        name: originalName,
        singleAgent: { agentId: ORIGINAL_AGENT.agentId },
        grantedFeatures: GRANTED_FEATURES,
      })

      // 2b. Narrow manager swaps agent while omitting grantedFeatures -> still 403 WORKFLOW_GRANT_FEATURE_REQUIRED.
      const swapOmitGrantRes = await apiRequest(request, 'PUT', PROCESSES_PATH, {
        token: narrowManager,
        data: {
          id: grantedProcessId,
          name: `${originalName} swapped omit`,
          workflowMode: 'single_agent',
          singleAgent: SWAPPED_AGENT,
        },
      })
      expect(swapOmitGrantRes.status()).toBe(403)
      expect(await readJsonSafe(swapOmitGrantRes)).toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })

      // 2c. Narrow manager lowers autoApproveThreshold (execution change) while keeping grant -> 403.
      const onResultChangeRes = await apiRequest(request, 'PUT', PROCESSES_PATH, {
        token: narrowManager,
        data: {
          id: grantedProcessId,
          name: originalName,
          workflowMode: 'single_agent',
          singleAgent: {
            agentId: ORIGINAL_AGENT.agentId,
            onResult: { autoApproveThreshold: 0.5, autoApproveMargin: 0 },
          },
          grantedFeatures: GRANTED_FEATURES,
        },
      })
      expect(onResultChangeRes.status()).toBe(403)
      expect(await readJsonSafe(onResultChangeRes)).toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })

      // 3. Control: narrow manager asking for a wider grant -> 403 WORKFLOW_GRANT_FEATURE_REQUIRED.
      const widerGrantRes = await apiRequest(request, 'PUT', PROCESSES_PATH, {
        token: narrowManager,
        data: {
          id: grantedProcessId,
          name: originalName,
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
          grantedFeatures: [...GRANTED_FEATURES, 'sales.orders.manage'],
        },
      })
      expect(widerGrantRes.status()).toBe(403)
      expect(await readJsonSafe(widerGrantRes)).toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })

      // 4. Control: same edit directly through PUT /api/workflows/definitions/{id} -> 403 WORKFLOW_GRANT_FEATURE_REQUIRED.
      const directWorkflowRes = await apiRequest(
        request,
        'PUT',
        `${WORKFLOW_DEFINITIONS_PATH}/${encodeURIComponent(workflowBefore.id)}`,
        {
          token: narrowManager,
          data: {
            definition: {
              ...workflowBefore.definition,
              steps: ((workflowBefore.definition.steps as Array<Record<string, unknown>>) ?? []).map((step) =>
                step.stepId === 'invoke_agent'
                  ? {
                      ...step,
                      activities: [
                        {
                          activityId: 'invoke_agent',
                          activityName: `Invoke ${SWAPPED_AGENT.agentId}`,
                          activityType: 'INVOKE_AGENT',
                          config: {
                            agentId: SWAPPED_AGENT.agentId,
                            inputFromWorkflowContext: true,
                            onResult: SWAPPED_AGENT.onResult,
                          },
                        },
                      ],
                    }
                  : step,
              ),
            },
          },
        },
      )
      expect(directWorkflowRes.status()).toBe(403)
      expect(await readJsonSafe(directWorkflowRes)).toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })

      // 5. Narrow manager CAN still rename the process (both with explicit and omitted grantedFeatures).
      const renamedName = `${originalName} renamed`
      const renameRes = await apiRequest(request, 'PUT', PROCESSES_PATH, {
        token: narrowManager,
        data: {
          id: grantedProcessId,
          name: renamedName,
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
          grantedFeatures: GRANTED_FEATURES,
        },
      })
      expect(renameRes.status(), 'narrow manager can rename a granted process').toBe(200)
      expect(await readProcess(grantedProcessId)).toMatchObject({
        name: renamedName,
        singleAgent: { agentId: ORIGINAL_AGENT.agentId },
        grantedFeatures: GRANTED_FEATURES,
      })

      const renamedAgain = `${originalName} renamed again`
      const renameOmitGrantRes = await apiRequest(request, 'PUT', PROCESSES_PATH, {
        token: narrowManager,
        data: {
          id: grantedProcessId,
          name: renamedAgain,
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
        },
      })
      expect(renameOmitGrantRes.status(), 'rename omitting grantedFeatures succeeds and preserves grant').toBe(200)
      expect(await readProcess(grantedProcessId)).toMatchObject({
        name: renamedAgain,
        singleAgent: { agentId: ORIGINAL_AGENT.agentId },
        grantedFeatures: GRANTED_FEATURES,
      })

      // 6. Partial grant manager (has grant_features + customers.people.view, lacks sales.orders.view) -> 403 EXCEEDS.
      const partialSwapRes = await apiRequest(request, 'PUT', PROCESSES_PATH, {
        token: partialGrantManager,
        data: {
          id: grantedProcessId,
          name: renamedAgain,
          workflowMode: 'single_agent',
          singleAgent: SWAPPED_AGENT,
          grantedFeatures: GRANTED_FEATURES,
        },
      })
      expect(partialSwapRes.status()).toBe(403)
      expect(await readJsonSafe(partialSwapRes)).toMatchObject({
        code: 'WORKFLOW_GRANT_EXCEEDS_GRANTOR_FEATURES',
        details: { missingFeatures: ['sales.orders.view'] },
      })
      expect((await readProcess(grantedProcessId)).singleAgent?.agentId).toBe(ORIGINAL_AGENT.agentId)

      // 7. Full grant manager (has grant_features + all granted features) CAN swap the agent.
      const authorizedSwapRes = await apiRequest(request, 'PUT', PROCESSES_PATH, {
        token: fullGrantManager,
        data: {
          id: grantedProcessId,
          name: renamedAgain,
          workflowMode: 'single_agent',
          singleAgent: SWAPPED_AGENT,
          grantedFeatures: GRANTED_FEATURES,
        },
      })
      expect(authorizedSwapRes.status(), 'authorized grant editor can swap agent').toBe(200)
      expect(await readProcess(grantedProcessId)).toMatchObject({
        name: renamedAgain,
        singleAgent: { agentId: SWAPPED_AGENT.agentId },
        grantedFeatures: GRANTED_FEATURES,
      })

      // 8. Ungranted admin-authored single-agent process: non-author swap -> 403 AUTHOR_REQUIRED; rename -> 200.
      const ungrantedName = `TC-13892 ungranted ${stamp}`
      const createdUngranted = await apiRequest(request, 'POST', PROCESSES_PATH, {
        token: admin,
        data: {
          name: ungrantedName,
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
          triggers: [{ kind: 'manual' }],
          enabled: true,
        },
      })
      expect(createdUngranted.status()).toBe(201)
      const ungrantedProcessId = expectId((await readJsonSafe<{ id?: string }>(createdUngranted))?.id, 'ungranted id')
      processIds.push(ungrantedProcessId)

      const ungrantedSwapRes = await apiRequest(request, 'PUT', PROCESSES_PATH, {
        token: narrowManager,
        data: {
          id: ungrantedProcessId,
          name: ungrantedName,
          workflowMode: 'single_agent',
          singleAgent: SWAPPED_AGENT,
        },
      })
      expect(ungrantedSwapRes.status()).toBe(403)
      expect(await readJsonSafe(ungrantedSwapRes)).toMatchObject({ code: 'WORKFLOW_EXECUTION_AUTHOR_REQUIRED' })

      const ungrantedRenameRes = await apiRequest(request, 'PUT', PROCESSES_PATH, {
        token: narrowManager,
        data: {
          id: ungrantedProcessId,
          name: `${ungrantedName} renamed`,
          workflowMode: 'single_agent',
          singleAgent: ORIGINAL_AGENT,
        },
      })
      expect(ungrantedRenameRes.status()).toBe(200)

      // 9. Non-superadmin selectedOrg !== homeOrg: grant edit rules enforce in the selected organization.
      const multiOrgManager = await createMultiOrgAdmin(request, {
        label: 'proc-grant-multiorg',
        features: processFeatures,
      })
      let secondaryProcessId: string | null = null
      try {
        expect(multiOrgManager.otherOrgId, 'multi-org actor has a secondary org').toBeTruthy()
        const superadminSecondaryHeaders = multiOrgManager.selectedOrgHeaders
        const createdInSecondary = await apiRequest(request, 'POST', PROCESSES_PATH, {
          token: superadmin,
          headers: superadminSecondaryHeaders,
          data: {
            name: `TC-13892 secondary org ${stamp}`,
            workflowMode: 'single_agent',
            singleAgent: ORIGINAL_AGENT,
            grantedFeatures: GRANTED_FEATURES,
            triggers: [{ kind: 'manual' }],
            enabled: true,
          },
        })
        expect(createdInSecondary.status(), 'superadmin creates granted process in secondary org').toBe(201)
        secondaryProcessId = expectId(
          (await readJsonSafe<{ id?: string }>(createdInSecondary))?.id,
          'secondary org process id',
        )

        const secondarySwapRes = await apiRequest(request, 'PUT', PROCESSES_PATH, {
          token: multiOrgManager.token,
          headers: multiOrgManager.selectedOrgHeaders,
          data: {
            id: secondaryProcessId,
            name: `TC-13892 secondary swap ${stamp}`,
            workflowMode: 'single_agent',
            singleAgent: SWAPPED_AGENT,
            grantedFeatures: GRANTED_FEATURES,
          },
        })
        expect(secondarySwapRes.status(), 'non-superadmin cannot swap agent in selected non-home org').toBe(403)
        expect(await readJsonSafe(secondarySwapRes)).toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })

        const secondaryRenameRes = await apiRequest(request, 'PUT', PROCESSES_PATH, {
          token: multiOrgManager.token,
          headers: multiOrgManager.selectedOrgHeaders,
          data: {
            id: secondaryProcessId,
            name: `TC-13892 secondary renamed ${stamp}`,
            workflowMode: 'single_agent',
            singleAgent: ORIGINAL_AGENT,
            grantedFeatures: GRANTED_FEATURES,
          },
        })
        expect(secondaryRenameRes.status(), 'non-superadmin can rename granted process in selected non-home org').toBe(200)
      } finally {
        if (secondaryProcessId) {
          await apiRequest(
            request,
            'DELETE',
            `${PROCESSES_PATH}?id=${encodeURIComponent(secondaryProcessId)}`,
            { token: superadmin, headers: multiOrgManager.selectedOrgHeaders },
          ).catch(() => undefined)
        }
        await multiOrgManager.cleanup()
      }
    } finally {
      for (const id of processIds) {
        await apiRequest(request, 'DELETE', `${PROCESSES_PATH}?id=${encodeURIComponent(id)}`, { token: admin }).catch(
          () => undefined,
        )
      }
      for (const id of userIds) await deleteUserIfExists(provisioning, superadmin, id)
      for (const id of roleIds) await deleteRoleIfExists(provisioning, superadmin, id)
    }
  })
})

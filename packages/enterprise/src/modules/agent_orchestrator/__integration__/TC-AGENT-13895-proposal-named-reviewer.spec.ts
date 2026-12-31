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
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  buildInspectorUserTaskDefinitionPayload,
  cancelWorkflowInstanceIfExists,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
  findInstanceUserTask,
  startWorkflowInstanceFixture,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'
import { FIXTURE_PASSWORD, uniqueStamp } from './helpers/agentAccessFixtures'
import {
  deleteAgentOrchestratorRowsForOrganization,
  insertAgentProposalFixtures,
  insertAgentRunFixtures,
} from './helpers/agentPerfFixtures'

/**
 * TC-AGENT-13895-proposal-named-reviewer (Issue #13895).
 *
 * Verifies through the real Next.js API stack + PostgreSQL that
 * `POST /api/agent_orchestrator/proposals/:id/dispose` enforces named-reviewer
 * assignment on the linked workflow `UserTask`:
 *   (a) Named reviewer disposes successfully (200) and closes the linked task.
 *   (b) A colleague with `agent_orchestrator.proposals.dispose` gets 403 and
 *       both the proposal and linked task stay untouched (control: completing
 *       the task on `/api/workflows/tasks/:id/complete` also returns 404).
 *   (c) A user holding `agent_orchestrator.proposals.dispose_override` can
 *       dispose on behalf of the named reviewer (200) and the action log
 *       records override audit metadata (`reviewerOverride`, `overriddenReviewerUserId`,
 *       `overrideFeature`, `userTaskId`).
 *   (d) Role-assigned and unassigned review tasks preserve existing behavior
 *       and remain disposable by a colleague holding `proposals.dispose` (200).
 */

export const integrationMeta = {
  description: 'Agent proposal dispose enforces named reviewer assignment on linked workflow task (#13895)',
  dependsOnModules: ['workflows', 'agent_orchestrator'],
  requiredEnvVars: ['OM_ENABLE_ENTERPRISE_MODULES_AGENTS'],
}

const AGENT_ID = 'qa.named_reviewer_13895'

async function linkProposalToTask(proposalId: string, taskId: string): Promise<void> {
  await withClient(async (client) => {
    await client.query('update agent_proposals set user_task_id = $2 where id = $1', [
      proposalId,
      taskId,
    ])
  })
}

async function clearTaskAssignment(taskId: string): Promise<void> {
  await withClient(async (client) => {
    await client.query(
      'update user_tasks set assigned_to = null, assigned_to_roles = null, claimed_by = null where id = $1',
      [taskId],
    )
  })
}

async function readProposalAndTaskState(proposalId: string, taskId: string) {
  return withClient(async (client) => {
    const proposalRes = await client.query<{ disposition: string; disposition_by_user_id: string | null }>(
      'select disposition, disposition_by_user_id from agent_proposals where id = $1',
      [proposalId],
    )
    const taskRes = await client.query<{ status: string; completed_by: string | null }>(
      'select status, completed_by from user_tasks where id = $1',
      [taskId],
    )
    return {
      proposal: proposalRes.rows[0] ?? null,
      task: taskRes.rows[0] ?? null,
    }
  })
}

type Actor = {
  userId: string
  roleId: string
  token: string
}

async function createActor(
  request: APIRequestContext,
  superadminToken: string,
  params: { tenantId: string; organizationId: string; label: string; stamp: string; features: string[] },
): Promise<Actor> {
  const roleId = await createRoleFixture(request, superadminToken, {
    name: `qa-13895-${params.label}-${params.stamp}`,
    tenantId: params.tenantId,
  })
  await setRoleAclFeatures(request, superadminToken, {
    roleId,
    features: params.features,
    organizations: [params.organizationId],
  })
  const email = `qa-13895-${params.label}-${params.stamp}@example.com`
  const userId = await createUserFixture(request, superadminToken, {
    email,
    password: FIXTURE_PASSWORD,
    organizationId: params.organizationId,
    roles: [roleId],
    name: `QA 13895 ${params.label}`,
  })
  const token = await getAuthToken(request, email, FIXTURE_PASSWORD)
  return { userId, roleId, token }
}

test.describe('TC-AGENT-13895: proposal dispose enforces named reviewer assignment', () => {
  test('enforces named reviewer, explicit override audit, and role/unassigned compatibility', async ({ request }) => {
    test.slow()
    expect(process.env.DATABASE_URL?.trim(), 'DATABASE_URL is required for seeding proposals').toBeTruthy()

    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenScope(await getAuthToken(request, 'admin'))
    expect(tenantId).toBeTruthy()

    const stamp = uniqueStamp()
    const numericStamp = Date.now()
    let orgId: string | null = null
    const userIds: string[] = []
    const roleIds: string[] = []
    const workflowDefIds: string[] = []
    const workflowInstanceIds: string[] = []
    let workflowAdminToken: string | null = null

    try {
      orgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-13895 ${stamp}`,
        tenantId,
      })

      const workflowAdmin = await createActor(request, superadminToken, {
        tenantId,
        organizationId: orgId,
        label: 'wf-admin',
        stamp,
        features: ['workflows.*'],
      })
      workflowAdminToken = workflowAdmin.token
      userIds.push(workflowAdmin.userId)
      roleIds.push(workflowAdmin.roleId)

      const reviewer = await createActor(request, superadminToken, {
        tenantId,
        organizationId: orgId,
        label: 'reviewer',
        stamp,
        features: [
          'agent_orchestrator.proposals.view',
          'agent_orchestrator.proposals.dispose',
          'workflows.tasks.view',
          'workflows.tasks.complete',
        ],
      })
      userIds.push(reviewer.userId)
      roleIds.push(reviewer.roleId)

      const colleague = await createActor(request, superadminToken, {
        tenantId,
        organizationId: orgId,
        label: 'colleague',
        stamp,
        features: [
          'agent_orchestrator.proposals.view',
          'agent_orchestrator.proposals.dispose',
          'workflows.tasks.view',
          'workflows.tasks.complete',
        ],
      })
      userIds.push(colleague.userId)
      roleIds.push(colleague.roleId)

      const overrideActor = await createActor(request, superadminToken, {
        tenantId,
        organizationId: orgId,
        label: 'override',
        stamp,
        features: [
          'agent_orchestrator.proposals.view',
          'agent_orchestrator.proposals.dispose',
          'agent_orchestrator.proposals.dispose_override',
          'audit_logs.view_self',
        ],
      })
      userIds.push(overrideActor.userId)
      roleIds.push(overrideActor.roleId)

      const seedLinkedProposalAndTask = async (
        suffix: string,
        userTaskConfig: Record<string, unknown>,
        clearAssignmentAfterStart = false,
      ) => {
        const defPayload = buildInspectorUserTaskDefinitionPayload(numericStamp, {
          suffix,
          stepName: 'Dispose agent proposal',
          postTaskTrigger: 'manual',
          userTaskConfig,
        })
        const defId = await createWorkflowDefinitionFixture(request, workflowAdmin.token, defPayload)
        workflowDefIds.push(defId)
        const instanceId = await startWorkflowInstanceFixture(request, workflowAdmin.token, {
          workflowId: defPayload.workflowId,
        })
        workflowInstanceIds.push(instanceId)
        const task = await findInstanceUserTask(request, workflowAdmin.token, instanceId, { timeoutMs: 30_000 })
        expect(task?.id, `review task created for ${suffix}`).toBeTruthy()
        const taskId = task!.id!
        if (clearAssignmentAfterStart) {
          await clearTaskAssignment(taskId)
        }

        const now = new Date()
        const [runId] = await insertAgentRunFixtures([
          { tenantId, organizationId: orgId!, agentId: AGENT_ID, createdAt: now },
        ])
        const [proposalId] = await insertAgentProposalFixtures([
          {
            tenantId,
            organizationId: orgId!,
            agentId: AGENT_ID,
            runId,
            disposition: 'pending',
            createdAt: now,
          },
        ])
        await linkProposalToTask(proposalId, taskId)
        return { proposalId, taskId }
      }

      // (a) + (b) Named reviewer task: colleague gets 403 (and task route returns 404);
      // proposal and task remain untouched; then named reviewer disposes with 200.
      const namedCase = await seedLinkedProposalAndTask('-named', {
        assignedTo: reviewer.userId,
        allowedActions: ['complete'],
        formSchema: { fields: [{ name: 'approved', type: 'boolean', label: 'Approved' }] },
      })

      const colleagueControl = await apiRequest(
        request,
        'POST',
        `/api/workflows/tasks/${encodeURIComponent(namedCase.taskId)}/complete`,
        { token: colleague.token, data: { formData: { approved: true } } },
      )
      expect(colleagueControl.status(), 'control: task route refuses colleague with 404').toBe(404)

      const colleagueDispose = await apiRequest(
        request,
        'POST',
        `/api/agent_orchestrator/proposals/${encodeURIComponent(namedCase.proposalId)}/dispose`,
        {
          token: colleague.token,
          data: { disposition: 'approved', selectedOptionId: 'primary' },
        },
      )
      expect(colleagueDispose.status(), 'colleague gets 403 on named-reviewer proposal').toBe(403)
      const deniedBody = await readJsonSafe<{ code?: string }>(colleagueDispose)
      expect(deniedBody?.code).toBe('PROPOSAL_ASSIGNED_TO_ANOTHER_REVIEWER')

      const stateAfterDeny = await readProposalAndTaskState(namedCase.proposalId, namedCase.taskId)
      expect(stateAfterDeny.proposal).toEqual({ disposition: 'pending', disposition_by_user_id: null })
      expect(stateAfterDeny.task).toEqual({ status: 'PENDING', completed_by: null })

      const reviewerDispose = await apiRequest(
        request,
        'POST',
        `/api/agent_orchestrator/proposals/${encodeURIComponent(namedCase.proposalId)}/dispose`,
        {
          token: reviewer.token,
          data: { disposition: 'approved', selectedOptionId: 'primary' },
        },
      )
      expect(reviewerDispose.status(), `named reviewer disposes: ${await reviewerDispose.text()}`).toBe(200)
      const stateAfterReviewer = await readProposalAndTaskState(namedCase.proposalId, namedCase.taskId)
      expect(stateAfterReviewer.proposal).toEqual({
        disposition: 'approved',
        disposition_by_user_id: reviewer.userId,
      })
      expect(stateAfterReviewer.task?.status).toBe('COMPLETED')

      // (c) Explicit override feature succeeds and writes audit metadata.
      const overrideCase = await seedLinkedProposalAndTask('-override', {
        assignedTo: reviewer.userId,
        allowedActions: ['complete'],
        formSchema: { fields: [{ name: 'approved', type: 'boolean', label: 'Approved' }] },
      })

      const overrideDispose = await apiRequest(
        request,
        'POST',
        `/api/agent_orchestrator/proposals/${encodeURIComponent(overrideCase.proposalId)}/dispose`,
        {
          token: overrideActor.token,
          data: { disposition: 'approved', selectedOptionId: 'primary' },
        },
      )
      expect(overrideDispose.status(), `override holder disposes: ${await overrideDispose.text()}`).toBe(200)
      const stateAfterOverride = await readProposalAndTaskState(overrideCase.proposalId, overrideCase.taskId)
      expect(stateAfterOverride.proposal).toEqual({
        disposition: 'approved',
        disposition_by_user_id: overrideActor.userId,
      })
      expect(stateAfterOverride.task?.status).toBe('COMPLETED')

      const auditResponse = await apiRequest(
        request,
        'GET',
        `/api/audit_logs/audit-logs/actions?resourceKind=agent_orchestrator.proposal&resourceId=${encodeURIComponent(overrideCase.proposalId)}`,
        { token: overrideActor.token },
      )
      expect(auditResponse.status(), `audit log query: ${await auditResponse.text()}`).toBe(200)
      const auditBody = await readJsonSafe<{
        items?: Array<{
          commandId?: string
          actorUserId?: string | null
          context?: Record<string, unknown> | null
        }>
      }>(auditResponse)
      const overrideEntry = (auditBody?.items ?? []).find(
        (entry) => entry.commandId === 'agent_orchestrator.proposals.dispose',
      )
      expect(overrideEntry, 'dispose audit entry recorded for override').toBeTruthy()
      expect(overrideEntry?.actorUserId).toBe(overrideActor.userId)
      expect(overrideEntry?.context).toMatchObject({
        reviewerOverride: true,
        overriddenReviewerUserId: reviewer.userId,
        overrideFeature: 'agent_orchestrator.proposals.dispose_override',
        userTaskId: overrideCase.taskId,
      })

      // (d) Role-assigned and unassigned tasks preserve existing behavior.
      const roleAssignedCase = await seedLinkedProposalAndTask('-role', {
        assignedToRoles: ['employee'],
        allowedActions: ['complete'],
        formSchema: { fields: [{ name: 'approved', type: 'boolean', label: 'Approved' }] },
      })
      const roleDispose = await apiRequest(
        request,
        'POST',
        `/api/agent_orchestrator/proposals/${encodeURIComponent(roleAssignedCase.proposalId)}/dispose`,
        {
          token: colleague.token,
          data: { disposition: 'approved', selectedOptionId: 'primary' },
        },
      )
      expect(roleDispose.status(), `role-assigned task remains disposable: ${await roleDispose.text()}`).toBe(200)

      const unassignedCase = await seedLinkedProposalAndTask(
        '-unassigned',
        {
          assignedToRoles: ['employee'],
          allowedActions: ['complete'],
          formSchema: { fields: [{ name: 'approved', type: 'boolean', label: 'Approved' }] },
        },
        true,
      )
      const unassignedDispose = await apiRequest(
        request,
        'POST',
        `/api/agent_orchestrator/proposals/${encodeURIComponent(unassignedCase.proposalId)}/dispose`,
        {
          token: colleague.token,
          data: { disposition: 'approved', selectedOptionId: 'primary' },
        },
      )
      expect(unassignedDispose.status(), `unassigned task remains disposable: ${await unassignedDispose.text()}`).toBe(
        200,
      )
    } finally {
      if (workflowAdminToken) {
        for (const instanceId of workflowInstanceIds) {
          await cancelWorkflowInstanceIfExists(request, workflowAdminToken, instanceId)
        }
        for (const defId of workflowDefIds) {
          await deleteWorkflowDefinitionIfExists(request, workflowAdminToken, defId)
        }
      }
      await deleteAgentOrchestratorRowsForOrganization(orgId).catch(() => {})
      for (const userId of userIds) await deleteUserIfExists(request, superadminToken, userId)
      for (const roleId of roleIds) await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, orgId)
    }
  })
})

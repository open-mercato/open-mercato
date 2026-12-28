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
  cancelWorkflowInstanceIfExists,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
  pollWorkflowInstance,
  startWorkflowInstanceFixture,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'
import { FIXTURE_PASSWORD, uniqueStamp } from './helpers/agentAccessFixtures'
import {
  deleteAgentOrchestratorRowsForOrganization,
  insertAgentProposalFixtures,
  insertAgentRunFixtures,
} from './helpers/agentPerfFixtures'

/**
 * TC-AGENT-14659-proposal-selected-option (Issue #14659).
 *
 * Verifies through the real Next.js API stack + PostgreSQL + workflow signal
 * execution that disposing a multi-option AgentProposal passes only the chosen
 * option at `proposalPayload.options.0` (plus `selectedOptionId`) to the resumed
 * workflow while retaining all options on `agent_proposals` for audit:
 *   (a) Approving option 2 (`hold`) applies option 2's action payload (not option 1's),
 *       sets `context.selectedOptionId = 'hold'`, preserves custom top-level payload
 *       fields, removes unchosen options from `context.proposalPayload.options`, and
 *       keeps both options on the persisted `agent_proposals` row.
 *   (b) Editing option 2 (`hold`) applies the edited action payload (not option 1's
 *       and not the unedited option 2) and sets `context.selectedOptionId = 'hold'`.
 *   (c) Rejecting leaves `appliedStage` untouched (effector skipped), omits
 *       `selectedOptionId`, and sets `context.disposition = 'rejected'`.
 */

export const integrationMeta = {
  description: 'Disposing a multi-option proposal resumes the workflow with the approved or edited option (#14659)',
  dependsOnModules: ['workflows', 'agent_orchestrator'],
  requiredEnvVars: ['OM_ENABLE_ENTERPRISE_MODULES_AGENTS'],
}

const AGENT_ID = 'qa.selected_option_14659'
const SIGNAL_NAME = 'agent_orchestrator.proposal.ready'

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
    name: `qa-14659-${params.label}-${params.stamp}`,
    tenantId: params.tenantId,
  })
  await setRoleAclFeatures(request, superadminToken, {
    roleId,
    features: params.features,
    organizations: [params.organizationId],
  })
  const email = `qa-14659-${params.label}-${params.stamp}@example.com`
  const userId = await createUserFixture(request, superadminToken, {
    email,
    password: FIXTURE_PASSWORD,
    organizationId: params.organizationId,
    roles: [roleId],
    name: `QA 14659 ${params.label}`,
  })
  const token = await getAuthToken(request, email, FIXTURE_PASSWORD)
  return { userId, roleId, token }
}

function buildProposalResumeWorkflowDefinition(timestamp: number, suffix: string) {
  return {
    workflowId: `qa-14659-selected-option-${suffix}-${timestamp}`,
    workflowName: `QA 14659 Selected Option (${suffix}) ${timestamp}`,
    description: 'Parks on agent_orchestrator.proposal.ready and records options.0 + selectedOptionId',
    version: 1,
    enabled: true,
    definition: {
      steps: [
        { stepId: 'start', stepName: 'Start', stepType: 'START' },
        {
          stepId: 'assess',
          stepName: 'Await Proposal Disposition',
          stepType: 'WAIT_FOR_SIGNAL',
          signalConfig: { signalName: SIGNAL_NAME },
        },
        { stepId: 'apply', stepName: 'Apply Selected Option', stepType: 'AUTOMATED' },
        { stepId: 'end', stepName: 'Done', stepType: 'END' },
      ],
      transitions: [
        {
          transitionId: 't_start_assess',
          fromStepId: 'start',
          toStepId: 'assess',
          trigger: 'auto',
          priority: 100,
        },
        {
          transitionId: 't_assess_apply',
          fromStepId: 'assess',
          toStepId: 'apply',
          trigger: 'auto',
          priority: 100,
          condition: {
            field: 'disposition',
            operator: 'IN',
            value: ['auto_approved', 'approved', 'edited'],
          },
          activities: [
            {
              activityId: 'capture_applied_option',
              activityName: 'Capture Applied Option',
              activityType: 'SET_VARIABLE',
              config: {
                assignments: [
                  { path: 'appliedStage', value: '{{context.proposalPayload.options.0.actions.0.payload.stage}}' },
                  { path: 'appliedOptionId', value: '{{context.selectedOptionId}}' },
                  { path: 'appliedCustomTag', value: '{{context.proposalPayload.customTag}}' },
                ],
              },
            },
          ],
        },
        {
          transitionId: 't_assess_reject',
          fromStepId: 'assess',
          toStepId: 'end',
          trigger: 'auto',
          priority: 50,
          condition: {
            field: 'disposition',
            operator: '=',
            value: 'rejected',
          },
        },
        {
          transitionId: 't_apply_end',
          fromStepId: 'apply',
          toStepId: 'end',
          trigger: 'auto',
          priority: 100,
        },
      ],
    },
  }
}

async function waitForWorkflowStatus(
  request: APIRequestContext,
  token: string,
  instanceId: string,
  expectedStatus: 'PAUSED' | 'COMPLETED',
): Promise<{ status?: string; context?: Record<string, unknown> }> {
  const snapshot = await pollWorkflowInstance(
    request,
    token,
    instanceId,
    (inst) => inst.status === expectedStatus,
    { timeoutMs: 15_000, intervalMs: 200 },
  )
  expect(snapshot?.status, `workflow instance ${instanceId} reached ${expectedStatus}`).toBe(expectedStatus)
  return {
    status: snapshot?.status,
    context: (snapshot?.context ?? undefined) as Record<string, unknown> | undefined,
  }
}

async function readDecryptedProposalFromApi(
  request: APIRequestContext,
  token: string,
  proposalId: string,
): Promise<{
  disposition: string | null
  selectedOptionId: string | null
  optionCount: number
}> {
  const response = await apiRequest(
    request,
    'GET',
    `/api/agent_orchestrator/proposals?id=${encodeURIComponent(proposalId)}`,
    { token },
  )
  expect(response.status(), `GET /api/agent_orchestrator/proposals?id=${proposalId}`).toBe(200)
  const body = await readJsonSafe<{
    items?: Array<{
      disposition?: string | null
      selected_option_id?: string | null
      selectedOptionId?: string | null
      payload?: unknown
    }>
  }>(response)
  const item = body?.items?.[0]
  expect(item, `proposal ${proposalId} returned by list API`).toBeTruthy()
  let parsedPayload: unknown = item?.payload
  if (typeof parsedPayload === 'string') {
    parsedPayload = JSON.parse(parsedPayload)
  }
  const options =
    parsedPayload && typeof parsedPayload === 'object' && Array.isArray((parsedPayload as { options?: unknown[] }).options)
      ? (parsedPayload as { options: unknown[] }).options
      : []
  return {
    disposition: item?.disposition ?? null,
    selectedOptionId: item?.selected_option_id ?? item?.selectedOptionId ?? null,
    optionCount: options.length,
  }
}

test.describe('TC-AGENT-14659: workflow applies the approved/edited proposal option', () => {
  test('applies option 2 on approve and edit, skips effector on reject, and preserves DB audit payload', async ({
    request,
  }) => {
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
    let operatorToken: string | null = null

    try {
      orgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-14659 ${stamp}`,
        tenantId,
      })

      const operator = await createActor(request, superadminToken, {
        tenantId,
        organizationId: orgId,
        label: 'operator',
        stamp,
        features: [
          'workflows.*',
          'agent_orchestrator.proposals.view',
          'agent_orchestrator.proposals.dispose',
        ],
      })
      operatorToken = operator.token
      userIds.push(operator.userId)
      roleIds.push(operator.roleId)

      const defPayload = buildProposalResumeWorkflowDefinition(numericStamp, 'multi')
      const defId = await createWorkflowDefinitionFixture(request, operator.token, defPayload)
      workflowDefIds.push(defId)

      const multiOptionPayload = {
        options: [
          {
            id: 'advance',
            label: 'Advance Deal',
            confidence: 0.15,
            actions: [{ type: 'set_stage', payload: { stage: 'unapproved_first_option' } }],
          },
          {
            id: 'hold',
            label: 'Hold Deal',
            confidence: 0.95,
            actions: [{ type: 'set_stage', payload: { stage: 'approved_second_option' } }],
          },
        ],
        rationale: 'Hold while awaiting legal review',
        customTag: 'custom-envelope-tag',
      }

      const seedParkedProposal = async (payload: unknown) => {
        const instanceId = await startWorkflowInstanceFixture(request, operator.token, {
          workflowId: defPayload.workflowId,
        })
        workflowInstanceIds.push(instanceId)

        await waitForWorkflowStatus(request, operator.token, instanceId, 'PAUSED')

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
            confidence: 0.95,
            workflowInstanceId: instanceId,
            stepId: 'assess',
            payload,
            createdAt: now,
          },
        ])
        return { instanceId, proposalId }
      }

      // (a) Approve option 2 ('hold') — workflow applies 'approved_second_option', not option 1.
      const approveCase = await seedParkedProposal(multiOptionPayload)
      const approveResp = await apiRequest(
        request,
        'POST',
        `/api/agent_orchestrator/proposals/${encodeURIComponent(approveCase.proposalId)}/dispose`,
        {
          token: operator.token,
          data: { disposition: 'approved', selectedOptionId: 'hold' },
        },
      )
      expect(approveResp.status(), `approve option 2: ${await approveResp.text()}`).toBe(200)

      const approvedInstance = await waitForWorkflowStatus(request, operator.token, approveCase.instanceId, 'COMPLETED')
      expect(approvedInstance.context?.disposition).toBe('approved')
      expect(approvedInstance.context?.selectedOptionId).toBe('hold')
      expect(approvedInstance.context?.appliedOptionId).toBe('hold')
      expect(approvedInstance.context?.appliedStage).toBe('approved_second_option')
      expect(approvedInstance.context?.appliedCustomTag).toBe('custom-envelope-tag')
      const approvedContextPayload = approvedInstance.context?.proposalPayload as {
        options?: Array<{ id?: string }>
      }
      expect(approvedContextPayload?.options).toHaveLength(1)
      expect(approvedContextPayload?.options?.[0]?.id).toBe('hold')

      const storedApproved = await readDecryptedProposalFromApi(request, operator.token, approveCase.proposalId)
      expect(storedApproved).toEqual({
        disposition: 'approved',
        selectedOptionId: 'hold',
        optionCount: 2,
      })

      // (b) Edit option 2 ('hold') — workflow applies the edited stage of option 2.
      const editCase = await seedParkedProposal(multiOptionPayload)
      const editedEnvelope = {
        options: [
          multiOptionPayload.options[0],
          {
            ...multiOptionPayload.options[1],
            actions: [{ type: 'set_stage', payload: { stage: 'edited_second_option' } }],
          },
        ],
        rationale: 'Operator edited option 2',
        customTag: 'edited-envelope-tag',
      }
      const editResp = await apiRequest(
        request,
        'POST',
        `/api/agent_orchestrator/proposals/${encodeURIComponent(editCase.proposalId)}/dispose`,
        {
          token: operator.token,
          data: {
            disposition: 'edited',
            selectedOptionId: 'hold',
            payload: editedEnvelope,
            reason: 'Adjusted stage for option 2',
          },
        },
      )
      expect(editResp.status(), `edit option 2: ${await editResp.text()}`).toBe(200)

      const editedInstance = await waitForWorkflowStatus(request, operator.token, editCase.instanceId, 'COMPLETED')
      expect(editedInstance.context?.disposition).toBe('edited')
      expect(editedInstance.context?.selectedOptionId).toBe('hold')
      expect(editedInstance.context?.appliedOptionId).toBe('hold')
      expect(editedInstance.context?.appliedStage).toBe('edited_second_option')
      expect(editedInstance.context?.appliedCustomTag).toBe('edited-envelope-tag')
      const editedContextPayload = editedInstance.context?.proposalPayload as {
        options?: Array<{ id?: string }>
      }
      expect(editedContextPayload?.options).toHaveLength(1)
      expect(editedContextPayload?.options?.[0]?.id).toBe('hold')

      const storedEdited = await readDecryptedProposalFromApi(request, operator.token, editCase.proposalId)
      expect(storedEdited).toEqual({
        disposition: 'edited',
        selectedOptionId: 'hold',
        optionCount: 2,
      })

      // (c) Reject — workflow skips apply step, appliedStage stays unset, selectedOptionId omitted.
      const rejectCase = await seedParkedProposal(multiOptionPayload)
      const rejectResp = await apiRequest(
        request,
        'POST',
        `/api/agent_orchestrator/proposals/${encodeURIComponent(rejectCase.proposalId)}/dispose`,
        {
          token: operator.token,
          data: {
            disposition: 'rejected',
            reason: 'Neither option is appropriate',
          },
        },
      )
      expect(rejectResp.status(), `reject proposal: ${await rejectResp.text()}`).toBe(200)

      const rejectedInstance = await waitForWorkflowStatus(request, operator.token, rejectCase.instanceId, 'COMPLETED')
      expect(rejectedInstance.context?.disposition).toBe('rejected')
      expect(rejectedInstance.context?.appliedStage).toBeUndefined()
      expect(rejectedInstance.context?.selectedOptionId).toBeUndefined()

      // (d) Model-omitted option ids (`primary_1`, `primary_2`): approving `primary_2` applies the second option.
      const implicitIdPayload = {
        options: [
          {
            label: 'Implicit First',
            confidence: 0.1,
            actions: [{ type: 'set_stage', payload: { stage: 'implicit_first_unapproved' } }],
          },
          {
            label: 'Implicit Second',
            confidence: 0.99,
            actions: [{ type: 'set_stage', payload: { stage: 'implicit_second_approved' } }],
          },
        ],
        customTag: 'implicit-id-tag',
      }
      const implicitCase = await seedParkedProposal(implicitIdPayload)
      const implicitResp = await apiRequest(
        request,
        'POST',
        `/api/agent_orchestrator/proposals/${encodeURIComponent(implicitCase.proposalId)}/dispose`,
        {
          token: operator.token,
          data: { disposition: 'approved', selectedOptionId: 'primary_2' },
        },
      )
      expect(implicitResp.status(), `approve implicit primary_2: ${await implicitResp.text()}`).toBe(200)

      const implicitInstance = await waitForWorkflowStatus(request, operator.token, implicitCase.instanceId, 'COMPLETED')
      expect(implicitInstance.context?.selectedOptionId).toBe('primary_2')
      expect(implicitInstance.context?.appliedOptionId).toBe('primary_2')
      expect(implicitInstance.context?.appliedStage).toBe('implicit_second_approved')
      expect(implicitInstance.context?.appliedCustomTag).toBe('implicit-id-tag')
      const implicitContextPayload = implicitInstance.context?.proposalPayload as {
        options?: Array<{ id?: string }>
      }
      expect(implicitContextPayload?.options).toHaveLength(1)
      expect(implicitContextPayload?.options?.[0]?.id).toBe('primary_2')
    } finally {
      if (operatorToken) {
        for (const instanceId of workflowInstanceIds) {
          await cancelWorkflowInstanceIfExists(request, operatorToken, instanceId)
        }
        for (const defId of workflowDefIds) {
          await deleteWorkflowDefinitionIfExists(request, operatorToken, defId)
        }
      }
      if (orgId) {
        await withClient(async (client) => {
          await client.query('delete from agent_eval_cases where organization_id = $1', [orgId])
          await client.query('delete from agent_corrections where organization_id = $1', [orgId])
        }).catch(() => {})
      }
      await deleteAgentOrchestratorRowsForOrganization(orgId).catch(() => {})
      for (const userId of userIds) await deleteUserIfExists(request, superadminToken, userId)
      for (const roleId of roleIds) await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, orgId)
    }
  })
})

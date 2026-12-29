import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createStaffTeamFixture, deleteStaffEntityIfExists } from '@open-mercato/core/helpers/integration/staffFixtures'
import {
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
  pollWorkflowInstance,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

/**
 * TC-WF-13994 [P0] (API / Security): event-triggered workflow starts enforce
 * `maxConcurrentInstances` when matching events arrive in parallel.
 *
 * Covers:
 * - Sending 10 parallel `POST /api/staff/teams` requests against a workflow
 *   triggered by `staff.team.created` with `maxConcurrentInstances: 1` starts
 *   exactly 1 active run across repeated rounds.
 * - Control: sending 4 sequential `POST /api/staff/teams` requests one after
 *   another likewise starts exactly 1 active run.
 */
export const integrationMeta = { dependsOnModules: ['workflows', 'staff'] }

const ACTIVE_STATUSES = new Set(['RUNNING', 'PAUSED', 'WAITING_FOR_ACTIVITIES', 'FORKED', 'COMPENSATING'])
const PAGE_SIZE = 100
const SETTLE_MS = 3_000

type WorkflowInstanceListItem = {
  id: string
  status?: string
}

function buildTriggeredWaitDefinition(workflowId: string, stamp: string) {
  return {
    workflowId,
    workflowName: `QA 13994 Concurrency Limit ${stamp}`,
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
              activityId: 'hold',
              activityName: 'Hold active run',
              activityType: 'WAIT',
              async: true,
              config: { duration: 'PT5M' },
            },
          ],
        },
      ],
      triggers: [
        {
          triggerId: 'on-staff-team-created',
          name: `QA staff team created ${stamp}`,
          eventPattern: 'staff.team.created',
          enabled: true,
          priority: 0,
          config: { maxConcurrentInstances: 1 },
        },
      ],
    },
  }
}

async function listWorkflowInstances(
  request: APIRequestContext,
  token: string,
  workflowId: string,
): Promise<WorkflowInstanceListItem[]> {
  const instances: WorkflowInstanceListItem[] = []
  let hasMore = true
  for (let offset = 0; hasMore; offset += PAGE_SIZE) {
    const response = await apiRequest(
      request,
      'GET',
      `/api/workflows/instances?workflowId=${encodeURIComponent(workflowId)}&limit=${PAGE_SIZE}&offset=${offset}`,
      { token },
    )
    const body = await readJsonSafe<{ data?: WorkflowInstanceListItem[]; pagination?: { hasMore?: boolean } }>(
      response,
    )
    if (response.status() !== 200) {
      throw new Error(`GET /api/workflows/instances returned ${response.status()}: ${JSON.stringify(body)}`)
    }
    instances.push(...(body?.data ?? []))
    hasMore = body?.pagination?.hasMore === true
  }
  return instances
}

async function disableDefinitionIfExists(
  request: APIRequestContext,
  token: string,
  definitionId: string | null,
): Promise<void> {
  if (!definitionId) return
  await apiRequest(request, 'PUT', `/api/workflows/definitions/${encodeURIComponent(definitionId)}`, {
    token,
    data: { enabled: false },
  }).catch(() => undefined)
}

async function cancelInstances(
  request: APIRequestContext,
  token: string,
  instanceIds: string[],
): Promise<void> {
  if (instanceIds.length === 0) return
  await apiRequest(request, 'POST', '/api/workflows/instances/bulk-replay', {
    token,
    data: { action: 'cancel', ids: instanceIds },
  }).catch(() => undefined)
  for (const instanceId of instanceIds) {
    await pollWorkflowInstance(
      request,
      token,
      instanceId,
      (data) => data.status === 'CANCELLED' || data.status === 'COMPLETED' || data.status === 'FAILED',
      { timeoutMs: 10_000, onTimeout: 'returnLast' },
    ).catch(() => undefined)
  }
}

test.describe('TC-WF-13994: event trigger maxConcurrentInstances holds under parallel bursts', () => {
  test('10 parallel staff.team.created events start only one active run per round', async ({ request }) => {
    test.setTimeout(120_000)

    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 12)
    const workflowId = `qa-wf-13994-parallel-${stamp}`
    let definitionId: string | null = null
    const createdTeamIds: string[] = []

    try {
      definitionId = await createWorkflowDefinitionFixture(
        request,
        token,
        buildTriggeredWaitDefinition(workflowId, `parallel-${stamp}`),
      )

      const seenInstanceIds = new Set<string>()
      for (let round = 1; round <= 2; round += 1) {
        const roundTeamIds = await Promise.all(
          Array.from({ length: 10 }, (_, idx) =>
            createStaffTeamFixture(request, token, `QA 13994 P${round}-${idx}-${stamp}`),
          ),
        )
        createdTeamIds.push(...roundTeamIds)

        await expect
          .poll(
            async () => {
              const all = await listWorkflowInstances(request, token, workflowId)
              return all.filter((item) => ACTIVE_STATUSES.has(String(item.status ?? ''))).length
            },
            {
              timeout: 30_000,
              message: `round ${round}: expected an active workflow instance to start`,
            },
          )
          .toBeGreaterThan(0)

        // Allow any racing subscribers to finish committing before asserting the cap
        await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))

        const instances = await listWorkflowInstances(request, token, workflowId)
        const activeInstances = instances.filter((item) => ACTIVE_STATUSES.has(String(item.status ?? '')))
        const newInstances = instances.filter((item) => !seenInstanceIds.has(item.id))
        expect(
          activeInstances,
          `round ${round}: expected exactly 1 active run under maxConcurrentInstances=1, found ${activeInstances.length}`,
        ).toHaveLength(1)
        expect(
          newInstances,
          `round ${round}: expected exactly 1 started run in this round, found ${newInstances.length}`,
        ).toHaveLength(1)

        for (const item of newInstances) seenInstanceIds.add(item.id)

        await cancelInstances(
          request,
          token,
          activeInstances.map((item) => item.id),
        )
      }
    } finally {
      await disableDefinitionIfExists(request, token, definitionId)
      const remaining = await listWorkflowInstances(request, token, workflowId).catch(() => [])
      const nonTerminal = remaining
        .filter((item) => item.status !== 'CANCELLED' && item.status !== 'COMPLETED' && item.status !== 'FAILED')
        .map((item) => item.id)
      await cancelInstances(request, token, nonTerminal)
      for (const teamId of createdTeamIds) {
        await deleteStaffEntityIfExists(request, token, '/api/staff/teams', teamId)
      }
      await deleteWorkflowDefinitionIfExists(request, token, definitionId)
    }
  })

  test('control: four sequential staff.team.created events start one active run', async ({ request }) => {
    test.setTimeout(120_000)

    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 12)
    const workflowId = `qa-wf-13994-sequential-${stamp}`
    let definitionId: string | null = null
    const createdTeamIds: string[] = []

    try {
      definitionId = await createWorkflowDefinitionFixture(
        request,
        token,
        buildTriggeredWaitDefinition(workflowId, `seq-${stamp}`),
      )

      for (let idx = 0; idx < 4; idx += 1) {
        const teamId = await createStaffTeamFixture(request, token, `QA 13994 S${idx}-${stamp}`)
        createdTeamIds.push(teamId)
      }

      await expect
        .poll(
          async () => {
            const all = await listWorkflowInstances(request, token, workflowId)
            return all.filter((item) => ACTIVE_STATUSES.has(String(item.status ?? ''))).length
          },
          {
            timeout: 30_000,
            message: 'sequential control: expected an active workflow instance to start',
          },
        )
        .toBeGreaterThan(0)

      await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))

      const instances = await listWorkflowInstances(request, token, workflowId)
      const activeInstances = instances.filter((item) => ACTIVE_STATUSES.has(String(item.status ?? '')))
      expect(activeInstances).toHaveLength(1)
      expect(instances).toHaveLength(1)
    } finally {
      await disableDefinitionIfExists(request, token, definitionId)
      const remaining = await listWorkflowInstances(request, token, workflowId).catch(() => [])
      const nonTerminal = remaining
        .filter((item) => item.status !== 'CANCELLED' && item.status !== 'COMPLETED' && item.status !== 'FAILED')
        .map((item) => item.id)
      await cancelInstances(request, token, nonTerminal)
      for (const teamId of createdTeamIds) {
        await deleteStaffEntityIfExists(request, token, '/api/staff/teams', teamId)
      }
      await deleteWorkflowDefinitionIfExists(request, token, definitionId)
    }
  })
})

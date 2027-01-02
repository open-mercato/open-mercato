import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import {
  buildMinimalDefinitionPayload,
  cancelWorkflowInstanceIfExists,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
  getWorkflowInstanceSnapshot,
  pollWorkflowInstance,
  startWorkflowInstanceFixture,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'
import translations from '../i18n/en.json' with { type: 'json' }

export const integrationMeta = { dependsOnModules: ['workflows', 'api_keys'] }

/**
 * TC-WF-090: a workflow runs with the rights of whoever starts it.
 *
 * - Publishing a version changes what new runs execute, so only the author may do it
 *   (403 `WORKFLOW_EXECUTION_AUTHOR_REQUIRED` otherwise) and it leaves an action log entry.
 * - Deleting a version so that an older one runs, and reusing the id of somebody else's
 *   deleted workflow, follow the same rule.
 * - A run stops acting for its starter once that account is deactivated.
 */
test.describe('TC-WF-090: workflow publish and starter authority', () => {
  test('only the author publishes a new version, and the publish is logged', async ({ request }) => {
    const admin = await getAuthToken(request, 'admin')
    const actors: ScopedActor[] = []
    const definitionIds: string[] = []
    const publish = (token: string, id: string) =>
      apiRequest(request, 'POST', `/api/workflows/definitions/${id}/publish`, { token, data: {} })

    try {
      const author = await createMinimalRoleUser(request, {
        label: 'wf-publish-author',
        features: ['workflows.definitions.view', 'workflows.definitions.create', 'workflows.definitions.publish'],
      })
      actors.push(author)
      const publisher = await createMinimalRoleUser(request, {
        label: 'wf-publish-other',
        features: [
          'workflows.definitions.view',
          'workflows.definitions.create',
          'workflows.definitions.publish',
          'workflows.definitions.delete',
        ],
      })
      actors.push(publisher)
      const remove = (token: string, id: string) =>
        apiRequest(request, 'DELETE', `/api/workflows/definitions/${id}`, { token })

      const payload = buildMinimalDefinitionPayload(Date.now(), '-publish-authority')
      const sourceId = await createWorkflowDefinitionFixture(request, author.token, payload)
      definitionIds.push(sourceId)
      const listVersions = async () => {
        const query = new URLSearchParams({ workflowId: payload.workflowId })
        const response = await apiRequest(request, 'GET', `/api/workflows/definitions?${query}`, { token: admin })
        expect(response.status()).toBe(200)
        return (await readJsonSafe<{ data: Array<{ id: string }> }>(response))?.data.map((item) => item.id)
      }

      const refused = await publish(publisher.token, sourceId)
      expect(refused.status()).toBe(403)
      expect(await readJsonSafe(refused)).toMatchObject({ code: 'WORKFLOW_EXECUTION_AUTHOR_REQUIRED' })
      expect(await listVersions()).toEqual([sourceId])

      const published = await publish(author.token, sourceId)
      const publishedBody = await readJsonSafe<{ data?: { id?: string; version?: number } }>(published)
      if (publishedBody?.data?.id) definitionIds.push(publishedBody.data.id)
      expect(published.status()).toBe(200)
      expect(publishedBody?.data).toMatchObject({ version: 2, lifecycle: 'published' })

      const query = new URLSearchParams({
        resourceKind: 'workflows.definition',
        resourceId: publishedBody!.data!.id!,
      })
      await expect.poll(async () => {
        const response = await apiRequest(request, 'GET', `/api/audit_logs/audit-logs/actions?${query}`, { token: admin })
        const body = await readJsonSafe<{ items: Array<{ commandId: string }> }>(response)
        return body?.items.map((entry) => entry.commandId)
      }).toEqual(['workflows.definitions.publish'])

      const uncovering = await remove(publisher.token, publishedBody!.data!.id!)
      expect(uncovering.status()).toBe(403)
      expect(await readJsonSafe(uncovering)).toMatchObject({ code: 'WORKFLOW_EXECUTION_AUTHOR_REQUIRED' })

      for (const id of [publishedBody!.data!.id!, sourceId]) {
        expect((await remove(admin, id)).status()).toBe(200)
      }
      const reused = await apiRequest(request, 'POST', '/api/workflows/definitions', {
        token: publisher.token,
        data: payload,
      })
      const reusedBody = await readJsonSafe<{ code?: string; data?: { id?: string } }>(reused)
      if (reusedBody?.data?.id) definitionIds.push(reusedBody.data.id)
      expect(reused.status()).toBe(403)
      expect(reusedBody).toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })
    } finally {
      for (const id of definitionIds.reverse()) await deleteWorkflowDefinitionIfExists(request, admin, id)
      for (const actor of actors) await actor.cleanup()
    }
  })

  test('a run no longer calls the API for a starter who was deactivated', async ({ request }) => {
    test.setTimeout(120_000)
    const admin = await getAuthToken(request, 'admin')
    let starter: ScopedActor | null = null
    let definitionId: string | null = null
    const instanceIds: string[] = []

    try {
      const actor = await createMinimalRoleUser(request, {
        label: 'wf-starter',
        features: [
          'workflows.definitions.view',
          'workflows.definitions.create',
          'workflows.instances.view',
          'workflows.instances.create',
        ],
      })
      starter = actor

      const payload = buildMinimalDefinitionPayload(Date.now(), '-starter-authority')
      definitionId = await createWorkflowDefinitionFixture(request, actor.token, {
        ...payload,
        definition: {
          steps: [
            { stepId: 'start', stepName: 'Start', stepType: 'START' },
            { stepId: 'end', stepName: 'End', stepType: 'END' },
          ],
          transitions: [{
            transitionId: 'start-to-end',
            fromStepId: 'start',
            toStepId: 'end',
            trigger: 'manual',
            activities: [{
              activityId: 'call_api',
              activityName: 'Call API',
              activityType: 'CALL_API',
              config: { endpoint: '{{env.APP_URL}}/api/workflows/definitions?pageSize=1', method: 'GET' },
              retryPolicy: { maxAttempts: 1, initialIntervalMs: 0, backoffCoefficient: 1, maxIntervalMs: 0 },
            }],
          }],
        },
      })

      const startRun = async () => {
        const id = await startWorkflowInstanceFixture(request, actor.token, {
          workflowId: payload.workflowId,
          initialContext: {},
        })
        instanceIds.push(id)
        await pollWorkflowInstance(request, admin, id, (run) => run.status === 'RUNNING' && run.currentStepId === 'start')
        return id
      }
      const advance = (id: string) =>
        apiRequest(request, 'POST', `/api/workflows/instances/${id}/advance`, { token: admin, data: {} })

      const activeRun = await startRun()
      const laterRun = await startRun()

      expect((await advance(activeRun)).status(), 'an active starter keeps working').toBe(200)

      const deactivated = await apiRequest(request, 'PUT', '/api/auth/users', {
        token: admin,
        data: { id: actor.userId, isConfirmed: false },
      })
      expect(deactivated.status()).toBe(200)

      const refused = await advance(laterRun)
      const refusedBody = await readJsonSafe<{ reason?: string }>(refused)
      expect(refused.status(), JSON.stringify(refusedBody)).toBe(400)
      expect(refusedBody?.reason ?? '').toContain(translations['workflows.errors.executionUserInactive'])
      const run = await getWorkflowInstanceSnapshot(request, admin, laterRun)
      expect(run?.status).not.toBe('COMPLETED')
      expect(run?.context?.['Call API']).toBeUndefined()
    } finally {
      for (const id of instanceIds) await cancelWorkflowInstanceIfExists(request, admin, id)
      await deleteWorkflowDefinitionIfExists(request, admin, definitionId)
      await starter?.cleanup()
    }
  })
})

import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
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
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  cancelWorkflowInstanceIfExists,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
  getWorkflowInstanceSnapshot,
  pollWorkflowInstance,
  startWorkflowInstanceFixture,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

export const integrationMeta = { dependsOnModules: ['workflows'] }

const definitionPath = (id: string) => `/api/workflows/definitions/${id}`
const advancePath = (id: string) => `/api/workflows/instances/${id}/advance`
const definition = {
  steps: [
    { stepId: 'start', stepName: 'Start', stepType: 'START' },
    { stepId: 'end', stepName: 'End', stepType: 'END' },
  ],
  transitions: [{ transitionId: 'advance', fromStepId: 'start', toStepId: 'end', trigger: 'manual' }],
}
const editedDefinition = {
  ...definition,
  transitions: [{ ...definition.transitions[0], priority: 10 }],
}

test('workflow editing and manual advancement enforce execution authority by role and organization', async ({ request }) => {
  const admin = await getAuthToken(request, 'admin')
  const { tenantId, organizationId } = getTokenScope(admin)
  const stamp = randomUUID()
  const password = `QaWorkflow1!${stamp}`
  const definitionIds: string[] = []
  const instanceIds: string[] = []

  await withCredentialIsolatedRequest(async (provisioning) => {
    const superadmin = await getAuthToken(provisioning, 'superadmin')
    const roleIds: string[] = []
    const userIds: string[] = []
    let foreignOrganization: string | null = null
    const makeActor = async (label: string, orgId: string, features: string[]) => {
      const roleName = `qa-wf-${label}-${stamp}`
      const email = `${roleName}@example.test`
      const roleId = await createRoleFixture(provisioning, superadmin, { name: roleName, tenantId })
      roleIds.push(roleId)
      await setRoleAclFeatures(provisioning, superadmin, { roleId, features, organizations: [orgId] })
      userIds.push(await createUserFixture(provisioning, superadmin, { email, password, organizationId: orgId, roles: [roleId] }))
      return getAuthToken(request, email, password)
    }

    try {
      const definitionFeatures = ['workflows.definitions.view', 'workflows.definitions.edit']
      const advanceFeatures = ['workflows.instances.view', 'workflows.instances.advance']
      const author = await makeActor('author', organizationId, [
        ...definitionFeatures, ...advanceFeatures, 'workflows.definitions.create',
      ])
      const grantEditor = await makeActor('grant-editor', organizationId, [
        ...definitionFeatures, ...advanceFeatures, 'workflows.definitions.grant_features', 'workflows.instances.update_context',
      ])
      foreignOrganization = await createOrganizationFixture(provisioning, superadmin, { tenantId, name: `Workflow QA ${stamp}` })
      const foreignEditor = await makeActor('foreign', foreignOrganization, definitionFeatures)

      const explicitWorkflowId = `qa-wf-granted-${stamp}`
      const explicitId = await createWorkflowDefinitionFixture(request, admin, {
        workflowId: explicitWorkflowId,
        workflowName: 'Workflow with an execution grant',
        version: 1,
        enabled: true,
        definition,
        grantedFeatures: ['workflows.instances.view'],
      })
      definitionIds.push(explicitId)
      const implicitId = await createWorkflowDefinitionFixture(request, author, {
        workflowId: `qa-wf-implicit-${stamp}`, workflowName: 'Workflow owned by its author', version: 1, definition,
      })
      definitionIds.push(implicitId)

      const edit = (token: string, id: string) => apiRequest(request, 'PUT', definitionPath(id), { token, data: { definition: editedDefinition } })
      const readDefinition = async (id: string) => {
        const response = await apiRequest(request, 'GET', definitionPath(id), { token: admin })
        expect(response.status()).toBe(200)
        return (await readJsonSafe<{ data: unknown }>(response))?.data
      }
      const unchanged = await readDefinition(explicitId)
      const retainedGrant = await edit(author, explicitId)
      expect(retainedGrant.status()).toBe(403)
      expect(await readJsonSafe(retainedGrant)).toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })
      expect([403, 404]).toContain((await edit(foreignEditor, explicitId)).status())
      expect(await readDefinition(explicitId)).toEqual(unchanged)

      const implicitBefore = await readDefinition(implicitId)
      const nonAuthor = await edit(grantEditor, implicitId)
      expect(nonAuthor.status()).toBe(403)
      expect(await readJsonSafe(nonAuthor)).toMatchObject({ code: 'WORKFLOW_EXECUTION_AUTHOR_REQUIRED' })
      expect(await readDefinition(implicitId)).toEqual(implicitBefore)
      expect((await edit(author, implicitId)).status()).toBe(200)
      expect((await edit(grantEditor, explicitId)).status()).toBe(200)

      for (const token of [author, grantEditor]) {
        const id = await startWorkflowInstanceFixture(request, admin, { workflowId: explicitWorkflowId, initialContext: {} })
        instanceIds.push(id)
        await pollWorkflowInstance(request, admin, id, (run) => run.status === 'RUNNING' && run.currentStepId === 'start')
        if (token === author) {
          expect((await apiRequest(request, 'POST', advancePath(id), { token, data: { contextUpdates: { decision: 'ready' } } })).status()).toBe(403)
          expect((await getWorkflowInstanceSnapshot(request, admin, id))?.context).not.toHaveProperty('decision')
        }
        const data = token === grantEditor ? { contextUpdates: { decision: 'ready' } } : {}
        expect((await apiRequest(request, 'POST', advancePath(id), { token, data })).status()).toBe(200)
        const advanced = await getWorkflowInstanceSnapshot(request, admin, id)
        expect(advanced?.currentStepId).toBe('end')
        if (token === grantEditor) expect(advanced?.context).toMatchObject({ decision: 'ready' })
      }
    } finally {
      for (const id of instanceIds) await cancelWorkflowInstanceIfExists(request, admin, id)
      for (const id of definitionIds) await deleteWorkflowDefinitionIfExists(request, admin, id)
      for (const id of userIds) await deleteUserIfExists(provisioning, superadmin, id)
      for (const id of roleIds) await deleteRoleIfExists(provisioning, superadmin, id)
      await deleteOrganizationIfExists(provisioning, superadmin, foreignOrganization)
    }
  })
})

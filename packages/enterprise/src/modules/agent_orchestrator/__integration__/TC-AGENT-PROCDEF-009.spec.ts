import { randomUUID } from 'node:crypto'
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
import { deleteGeneralEntityIfExists, expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import {
  cancelWorkflowInstanceIfExists,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

export const integrationMeta = { dependsOnModules: ['agent_orchestrator', 'customers', 'workflows'] }

/**
 * TC-AGENT-PROCDEF-009 — event-started processes must not run the bound
 * workflow with the definition author's roles, and binding a workflow requires
 * permission to start it (#13891).
 */

const DEFINITIONS = '/api/agent_orchestrator/processes'
const CALL_API_RETRY = { maxAttempts: 1, initialIntervalMs: 0, backoffCoefficient: 1, maxIntervalMs: 0 }

function callApiDefinition() {
  return {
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
            config: { endpoint: '/api/auth/users', method: 'GET' },
            retryPolicy: CALL_API_RETRY,
          },
        ],
      },
    ],
  }
}

async function createMultiOrgAdmin(request: APIRequestContext, input: { label: string; features: string[] }) {
  const superadmin = await getAuthToken(request, 'superadmin')
  const { tenantId, organizationId: homeOrgId } = getTokenScope(await getAuthToken(request, 'admin'))
  const suffix = randomUUID()
  const email = `qa-${input.label}-${suffix}@acme.com`
  const password = `QaPass!${suffix}`
  let otherOrgId: string | null = null
  let roleId: string | null = null
  let userId: string | null = null
  const cleanup = async () => {
    await deleteUserIfExists(request, superadmin, userId)
    await deleteRoleIfExists(request, superadmin, roleId)
    await deleteOrganizationIfExists(request, superadmin, otherOrgId)
  }
  try {
    otherOrgId = await createOrganizationFixture(request, superadmin, { name: `QA ${input.label} ${suffix}`, tenantId })
    roleId = await createRoleFixture(request, superadmin, { name: `qa-${input.label}-${suffix}`, tenantId })
    await setRoleAclFeatures(request, superadmin, { roleId, features: input.features, organizations: [homeOrgId, otherOrgId] })
    userId = await createUserFixture(request, superadmin, { email, password, organizationId: homeOrgId, roles: [roleId] })
    return {
      token: await getAuthToken(request, email, password),
      otherOrgId,
      selectedOrgHeaders: { Cookie: `om_selected_org=${otherOrgId}` },
      cleanup,
    }
  } catch (error) {
    await cleanup()
    throw error
  }
}

function contextContainsUserList(context: Record<string, unknown> | undefined): boolean {
  const serialized = JSON.stringify(context ?? {})
  return serialized.includes('"email"') && serialized.includes('@')
}

async function deleteDefinitionIfExists(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  id: string | null,
  headers?: Record<string, string>,
): Promise<void> {
  if (!id) return
  await apiRequest(request, 'DELETE', `${DEFINITIONS}?id=${encodeURIComponent(id)}`, { token, headers }).catch(() => undefined)
}

type ProcessDetail = {
  id: string
  name: string
  description?: string | null
  workflowId: string
  enabled: boolean
  triggers?: unknown[]
  inputDefaults?: Record<string, unknown> | null
}

async function readProcess(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  id: string,
  headers?: Record<string, string>,
): Promise<ProcessDetail> {
  const response = await apiRequest(request, 'GET', `${DEFINITIONS}/${encodeURIComponent(id)}`, { token, headers })
  expect(response.status(), 'process detail must be readable').toBe(200)
  const body = await readJsonSafe<{ definition?: ProcessDetail }>(response)
  expect(body?.definition, 'process detail payload').toBeTruthy()
  return body!.definition as ProcessDetail
}

async function readListedProcess(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  id: string,
  headers: Record<string, string>,
): Promise<{ name: string; workflow_id: string }> {
  const response = await apiRequest(request, 'GET', `${DEFINITIONS}?id=${encodeURIComponent(id)}`, { token, headers })
  expect(response.status(), 'process list must be readable').toBe(200)
  const body = await readJsonSafe<{ items?: Array<{ name: string; workflow_id: string }> }>(response)
  expect(body?.items, 'process list payload').toHaveLength(1)
  return body!.items![0]
}

function selectedScopeHeaders(scope: { tenantId?: string; organizationId: string }): Record<string, string> {
  const cookies = [`om_selected_org=${encodeURIComponent(scope.organizationId)}`]
  if (scope.tenantId) cookies.unshift(`om_selected_tenant=${encodeURIComponent(scope.tenantId)}`)
  return { Cookie: cookies.join('; ') }
}

async function createScopedWorkflow(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  input: { workflowId: string; workflowName: string; headers?: Record<string, string> },
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/workflows/definitions', {
    token,
    headers: input.headers,
    data: {
      workflowId: input.workflowId,
      workflowName: input.workflowName,
      version: 1,
      enabled: true,
      definition: callApiDefinition(),
    },
  })
  const body = await readJsonSafe<{ data?: { id?: string } }>(response)
  expect(response.status(), `POST /api/workflows/definitions should return 201 (got ${response.status()})`).toBe(201)
  return expectId(body?.data?.id, 'Definition creation response should include data.id')
}

test.describe('TC-AGENT-PROCDEF-009: process triggers keep workflow identity', () => {
  test('event-started process runs do not borrow the workflow author roles', async ({ request }) => {
    test.setTimeout(120_000)
    const admin = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenScope(admin)
    const stamp = randomUUID()
    const password = `QaProcess1!${stamp}`
    let workflowDefinitionId: string | null = null
    let processId: string | null = null
    let personId: string | null = null
    let instanceId: string | null = null

    await withCredentialIsolatedRequest(async (provisioning) => {
      const superadmin = await getAuthToken(provisioning, 'superadmin')
      const roleIds: string[] = []
      const userIds: string[] = []

      try {
        const workflowId = `qa-proc-13891-wf-${stamp}`
        workflowDefinitionId = await createWorkflowDefinitionFixture(request, admin, {
          workflowId,
          workflowName: `QA TC-AGENT-PROCDEF-009 ${stamp}`,
          version: 1,
          enabled: true,
          definition: callApiDefinition(),
        })

        const roleId = await createRoleFixture(provisioning, superadmin, {
          name: `qa-proc-13891-${stamp}`,
          tenantId,
        })
        roleIds.push(roleId)
        await setRoleAclFeatures(provisioning, superadmin, {
          roleId,
          features: [
            'agent_orchestrator.proposals.view',
            'agent_orchestrator.processes.view',
            'agent_orchestrator.processes.manage',
            'workflows.definitions.view',
            'workflows.instances.view',
            'workflows.instances.create',
          ],
          organizations: [organizationId],
        })
        const email = `qa-proc-13891-${stamp}@example.test`
        userIds.push(await createUserFixture(provisioning, superadmin, {
          email,
          password,
          organizationId,
          roles: [roleId],
        }))
        const editor = await getAuthToken(request, email, password)
        expect((await apiRequest(request, 'GET', '/api/auth/users?pageSize=1', { token: editor })).status()).toBe(403)

        const created = await apiRequest(request, 'POST', DEFINITIONS, {
          token: editor,
          data: {
            name: `TC-PROCDEF-009 ${stamp}`,
            workflowMode: 'workflow',
            workflowId,
            enabled: true,
            triggers: [{ kind: 'event', eventPattern: 'customers.person.created', enabled: true }],
          },
        })
        expect(created.status(), 'editor with start permission can bind the workflow').toBe(201)
        processId = (await readJsonSafe<{ id?: string }>(created))?.id ?? null
        expect(processId).toBeTruthy()

        personId = await createPersonFixture(request, admin, {
          firstName: 'Process',
          lastName: `Identity ${stamp}`,
          displayName: `Process Identity ${stamp}`,
        })

        await expect.poll(async () => {
          const response = await apiRequest(
            request,
            'GET',
            `/api/workflows/instances?workflowId=${encodeURIComponent(workflowId)}`,
            { token: admin },
          )
          const body = await readJsonSafe<{
            data?: Array<{ id: string; status?: string; metadata?: { initiatedBy?: string } }>
          }>(response)
          const row = body?.data?.[0]
          instanceId = row?.id ?? null
          return row?.status ?? null
        }, { timeout: 45_000 }).toMatch(/COMPLETED|FAILED/)

        expect(instanceId).toBeTruthy()
        const detail = await apiRequest(
          request,
          'GET',
          `/api/workflows/instances/${encodeURIComponent(instanceId!)}`,
          { token: admin },
        )
        const body = await readJsonSafe<{
          data?: {
            status?: string
            context?: Record<string, unknown>
            metadata?: { initiatedBy?: string }
          }
        }>(detail)
        expect(body?.data?.status).toBe('FAILED')
        expect(body?.data?.metadata?.initiatedBy?.startsWith('process:')).toBe(true)
        expect(contextContainsUserList(body?.data?.context)).toBe(false)
      } finally {
        await cancelWorkflowInstanceIfExists(request, admin, instanceId)
        await deleteDefinitionIfExists(request, admin, processId)
        await deleteWorkflowDefinitionIfExists(request, admin, workflowDefinitionId)
        await deleteEntityIfExists(request, admin, '/api/customers/people', personId)
        for (const id of userIds) await deleteUserIfExists(provisioning, superadmin, id)
        for (const id of roleIds) await deleteRoleIfExists(provisioning, superadmin, id)
      }
    })
  })

  test('binding a process workflow requires permission to start workflows', async ({ request }) => {
    test.setTimeout(90_000)
    const admin = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenScope(admin)
    const stamp = randomUUID()
    const password = `QaProcess1!${stamp}`
    let workflowDefinitionId: string | null = null
    let processId: string | null = null

    await withCredentialIsolatedRequest(async (provisioning) => {
      const superadmin = await getAuthToken(provisioning, 'superadmin')
      const roleIds: string[] = []
      const userIds: string[] = []

      try {
        const workflowId = `qa-proc-13891-bind-${stamp}`
        workflowDefinitionId = await createWorkflowDefinitionFixture(request, admin, {
          workflowId,
          workflowName: `QA TC-AGENT-PROCDEF-009 bind ${stamp}`,
          version: 1,
          enabled: true,
          definition: callApiDefinition(),
        })

        const roleId = await createRoleFixture(provisioning, superadmin, {
          name: `qa-proc-13891-bind-${stamp}`,
          tenantId,
        })
        roleIds.push(roleId)
        await setRoleAclFeatures(provisioning, superadmin, {
          roleId,
          features: [
            'agent_orchestrator.proposals.view',
            'agent_orchestrator.processes.view',
            'agent_orchestrator.processes.manage',
            'workflows.definitions.view',
          ],
          organizations: [organizationId],
        })
        const email = `qa-proc-13891-bind-${stamp}@example.test`
        userIds.push(await createUserFixture(provisioning, superadmin, {
          email,
          password,
          organizationId,
          roles: [roleId],
        }))
        const editor = await getAuthToken(request, email, password)

        const created = await apiRequest(request, 'POST', DEFINITIONS, {
          token: editor,
          data: {
            name: `TC-PROCDEF-009 bind ${stamp}`,
            workflowMode: 'workflow',
            workflowId,
            enabled: true,
            triggers: [{ kind: 'event', eventPattern: 'customers.person.created', enabled: true }],
          },
        })
        processId = (await readJsonSafe<{ id?: string }>(created))?.id ?? null
        expect(created.status(), 'binding a workflow without start permission is refused').toBe(403)
      } finally {
        await deleteDefinitionIfExists(request, admin, processId)
        await deleteWorkflowDefinitionIfExists(request, admin, workflowDefinitionId)
        for (const id of userIds) await deleteUserIfExists(provisioning, superadmin, id)
        for (const id of roleIds) await deleteRoleIfExists(provisioning, superadmin, id)
      }
    })
  })

  test('PUT rebinding without start permission is refused and leaves the process unchanged', async ({ request }) => {
    test.setTimeout(90_000)
    const admin = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenScope(admin)
    const stamp = randomUUID()
    const password = `QaProcess1!${stamp}`
    let originalWorkflowId: string | null = null
    let nextWorkflowId: string | null = null
    let processId: string | null = null

    await withCredentialIsolatedRequest(async (provisioning) => {
      const superadmin = await getAuthToken(provisioning, 'superadmin')
      const roleIds: string[] = []
      const userIds: string[] = []

      try {
        originalWorkflowId = await createWorkflowDefinitionFixture(request, admin, {
          workflowId: `qa-proc-13891-put-a-${stamp}`,
          workflowName: `QA TC-AGENT-PROCDEF-009 put a ${stamp}`,
          version: 1,
          enabled: true,
          definition: callApiDefinition(),
        })
        nextWorkflowId = await createWorkflowDefinitionFixture(request, admin, {
          workflowId: `qa-proc-13891-put-b-${stamp}`,
          workflowName: `QA TC-AGENT-PROCDEF-009 put b ${stamp}`,
          version: 1,
          enabled: true,
          definition: callApiDefinition(),
        })

        const created = await apiRequest(request, 'POST', DEFINITIONS, {
          token: admin,
          data: {
            name: `TC-PROCDEF-009 put ${stamp}`,
            workflowMode: 'workflow',
            workflowId: `qa-proc-13891-put-a-${stamp}`,
            enabled: true,
            triggers: [{ kind: 'manual', enabled: true }],
          },
        })
        expect(created.status()).toBe(201)
        processId = (await readJsonSafe<{ id?: string }>(created))?.id ?? null
        expect(processId).toBeTruthy()
        const before = await readProcess(request, admin, processId!)

        const roleId = await createRoleFixture(provisioning, superadmin, {
          name: `qa-proc-13891-put-${stamp}`,
          tenantId,
        })
        roleIds.push(roleId)
        await setRoleAclFeatures(provisioning, superadmin, {
          roleId,
          features: [
            'agent_orchestrator.proposals.view',
            'agent_orchestrator.processes.view',
            'agent_orchestrator.processes.manage',
            'workflows.definitions.view',
          ],
          organizations: [organizationId],
        })
        const email = `qa-proc-13891-put-${stamp}@example.test`
        userIds.push(await createUserFixture(provisioning, superadmin, {
          email,
          password,
          organizationId,
          roles: [roleId],
        }))
        const editor = await getAuthToken(request, email, password)

        const rebound = await apiRequest(request, 'PUT', DEFINITIONS, {
          token: editor,
          data: {
            id: processId,
            name: before.name,
            workflowMode: 'workflow',
            workflowId: `qa-proc-13891-put-b-${stamp}`,
            enabled: true,
          },
        })
        expect(rebound.status(), 'rebinding without start permission is refused').toBe(403)
        expect(await readProcess(request, admin, processId!)).toMatchObject({
          name: before.name,
          workflowId: before.workflowId,
          enabled: before.enabled,
        })
      } finally {
        await deleteDefinitionIfExists(request, admin, processId)
        await deleteWorkflowDefinitionIfExists(request, admin, originalWorkflowId)
        await deleteWorkflowDefinitionIfExists(request, admin, nextWorkflowId)
        for (const id of userIds) await deleteUserIfExists(provisioning, superadmin, id)
        for (const id of roleIds) await deleteRoleIfExists(provisioning, superadmin, id)
      }
    })
  })

  test('binding a workflow from another organization or tenant is refused', async ({ request }) => {
    test.setTimeout(120_000)
    const admin = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenScope(admin)
    const stamp = randomUUID()
    let otherOrgId: string | null = null
    let otherTenantId: string | null = null
    let otherTenantOrgId: string | null = null
    let otherOrgWorkflowId: string | null = null
    let otherTenantWorkflowId: string | null = null
    let processId: string | null = null
    const otherOrgWorkflowKey = `qa-proc-13891-org-${stamp}`
    const otherTenantWorkflowKey = `qa-proc-13891-tenant-${stamp}`

    await withCredentialIsolatedRequest(async (provisioning) => {
      const superadmin = await getAuthToken(provisioning, 'superadmin')
      try {
        otherOrgId = await createOrganizationFixture(provisioning, superadmin, {
          name: `QA TC-AGENT-PROCDEF-009 org ${stamp}`,
          tenantId,
        })
        otherOrgWorkflowId = await createScopedWorkflow(request, superadmin, {
          workflowId: otherOrgWorkflowKey,
          workflowName: `QA TC-AGENT-PROCDEF-009 other org ${stamp}`,
          headers: selectedScopeHeaders({ tenantId, organizationId: otherOrgId }),
        })

        const otherOrgBind = await apiRequest(request, 'POST', DEFINITIONS, {
          token: admin,
          data: {
            name: `TC-PROCDEF-009 other org ${stamp}`,
            workflowMode: 'workflow',
            workflowId: otherOrgWorkflowKey,
            enabled: true,
            triggers: [{ kind: 'manual', enabled: true }],
          },
        })
        processId = (await readJsonSafe<{ id?: string }>(otherOrgBind))?.id ?? null
        expect(otherOrgBind.status(), 'binding another organization workflow is refused').toBe(400)
        expect(processId).toBeNull()

        const tenantCreated = await apiRequest(provisioning, 'POST', '/api/directory/tenants', {
          token: superadmin,
          data: { name: `QA TC-AGENT-PROCDEF-009 tenant ${stamp}` },
        })
        expect(tenantCreated.status(), 'POST /api/directory/tenants should return 201').toBe(201)
        otherTenantId = expectId((await readJsonSafe<{ id?: string }>(tenantCreated))?.id, 'tenant id')
        otherTenantOrgId = await createOrganizationFixture(provisioning, superadmin, {
          name: `QA TC-AGENT-PROCDEF-009 tenant org ${stamp}`,
          tenantId: otherTenantId,
        })
        otherTenantWorkflowId = await createScopedWorkflow(request, superadmin, {
          workflowId: otherTenantWorkflowKey,
          workflowName: `QA TC-AGENT-PROCDEF-009 other tenant ${stamp}`,
          headers: selectedScopeHeaders({ tenantId: otherTenantId, organizationId: otherTenantOrgId }),
        })

        const otherTenantBind = await apiRequest(request, 'POST', DEFINITIONS, {
          token: admin,
          data: {
            name: `TC-PROCDEF-009 other tenant ${stamp}`,
            workflowMode: 'workflow',
            workflowId: otherTenantWorkflowKey,
            enabled: true,
            triggers: [{ kind: 'manual', enabled: true }],
          },
        })
        processId = (await readJsonSafe<{ id?: string }>(otherTenantBind))?.id ?? null
        expect(otherTenantBind.status(), 'binding another tenant workflow is refused').toBe(400)
        expect(processId).toBeNull()

        const homeWorkflowId = await createWorkflowDefinitionFixture(request, admin, {
          workflowId: `qa-proc-13891-home-${stamp}`,
          workflowName: `QA TC-AGENT-PROCDEF-009 home ${stamp}`,
          version: 1,
          enabled: true,
          definition: callApiDefinition(),
        })
        const created = await apiRequest(request, 'POST', DEFINITIONS, {
          token: admin,
          data: {
            name: `TC-PROCDEF-009 home ${stamp}`,
            workflowMode: 'workflow',
            workflowId: `qa-proc-13891-home-${stamp}`,
            enabled: true,
            triggers: [{ kind: 'manual', enabled: true }],
          },
        })
        expect(created.status()).toBe(201)
        processId = (await readJsonSafe<{ id?: string }>(created))?.id ?? null
        const before = await readProcess(request, admin, processId!)
        const rebound = await apiRequest(request, 'PUT', DEFINITIONS, {
          token: admin,
          data: {
            id: processId,
            name: before.name,
            workflowMode: 'workflow',
            workflowId: otherOrgWorkflowKey,
            enabled: true,
          },
        })
        expect(rebound.status(), 'rebinding to another organization workflow is refused').toBe(400)
        expect(await readProcess(request, admin, processId!)).toMatchObject({
          workflowId: before.workflowId,
          name: before.name,
        })
        await deleteWorkflowDefinitionIfExists(request, admin, homeWorkflowId)
      } finally {
        await deleteDefinitionIfExists(request, admin, processId)
        await deleteWorkflowDefinitionIfExists(request, superadmin, otherOrgWorkflowId)
        await deleteWorkflowDefinitionIfExists(request, superadmin, otherTenantWorkflowId)
        await deleteOrganizationIfExists(provisioning, superadmin, otherOrgId)
        await deleteOrganizationIfExists(provisioning, superadmin, otherTenantOrgId)
        await deleteGeneralEntityIfExists(provisioning, superadmin, '/api/directory/tenants', otherTenantId)
      }
    })
  })

  test('a non-superadmin binds workflows in the selected organization, not the home organization', async ({ request }) => {
    test.setTimeout(120_000)
    const admin = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenScope(admin)
    const stamp = randomUUID()
    const actor = await createMultiOrgAdmin(request, {
      label: `procdef-009-${stamp.slice(0, 8)}`,
      features: [
        'agent_orchestrator.proposals.view',
        'agent_orchestrator.processes.view',
        'agent_orchestrator.processes.manage',
        'workflows.definitions.view',
        'workflows.instances.create',
      ],
    })
    let homeWorkflowDefId: string | null = null
    let otherWorkflowDefId: string | null = null
    let processId: string | null = null
    const homeWorkflowKey = `qa-proc-13891-sel-home-${stamp}`
    const otherWorkflowKey = `qa-proc-13891-sel-other-${stamp}`

    try {
      expect(actor.otherOrgId).toBeTruthy()
      homeWorkflowDefId = await createWorkflowDefinitionFixture(request, admin, {
        workflowId: homeWorkflowKey,
        workflowName: `QA TC-AGENT-PROCDEF-009 selected home ${stamp}`,
        version: 1,
        enabled: true,
        definition: callApiDefinition(),
      })
      const superadmin = await getAuthToken(request, 'superadmin')
      otherWorkflowDefId = await createScopedWorkflow(request, superadmin, {
        workflowId: otherWorkflowKey,
        workflowName: `QA TC-AGENT-PROCDEF-009 selected other ${stamp}`,
        headers: selectedScopeHeaders({ tenantId, organizationId: actor.otherOrgId! }),
      })

      const homeBindWhileSelectedOther = await apiRequest(request, 'POST', DEFINITIONS, {
        token: actor.token,
        headers: actor.selectedOrgHeaders,
        data: {
          name: `TC-PROCDEF-009 selected mismatch ${stamp}`,
          workflowMode: 'workflow',
          workflowId: homeWorkflowKey,
          enabled: true,
          triggers: [{ kind: 'manual', enabled: true }],
        },
      })
      processId = (await readJsonSafe<{ id?: string }>(homeBindWhileSelectedOther))?.id ?? null
      expect(homeBindWhileSelectedOther.status(), 'home-org workflow is invisible in the selected organization').toBe(400)
      expect(processId).toBeNull()

      const otherBind = await apiRequest(request, 'POST', DEFINITIONS, {
        token: actor.token,
        headers: actor.selectedOrgHeaders,
        data: {
          name: `TC-PROCDEF-009 selected match ${stamp}`,
          workflowMode: 'workflow',
          workflowId: otherWorkflowKey,
          enabled: true,
          triggers: [{ kind: 'manual', enabled: true }],
        },
      })
      expect(otherBind.status(), 'selected-org workflow can be bound by a non-superadmin').toBe(201)
      processId = (await readJsonSafe<{ id?: string }>(otherBind))?.id ?? null
      expect(processId).toBeTruthy()
      const before = await readListedProcess(request, actor.token, processId!, actor.selectedOrgHeaders)
      expect(before.workflow_id).toBe(otherWorkflowKey)

      const reboundHome = await apiRequest(request, 'PUT', DEFINITIONS, {
        token: actor.token,
        headers: actor.selectedOrgHeaders,
        data: {
          id: processId,
          name: before.name,
          workflowMode: 'workflow',
          workflowId: homeWorkflowKey,
          enabled: true,
        },
      })
      expect(reboundHome.status(), 'rebinding to the home-org workflow from the selected organization is refused').toBe(400)
      expect(await readListedProcess(request, actor.token, processId!, actor.selectedOrgHeaders)).toMatchObject({
        workflow_id: otherWorkflowKey,
      })
    } finally {
      await deleteDefinitionIfExists(request, actor.token, processId, actor.selectedOrgHeaders)
      await deleteWorkflowDefinitionIfExists(request, admin, homeWorkflowDefId)
      const superadmin = await getAuthToken(request, 'superadmin')
      await deleteWorkflowDefinitionIfExists(request, superadmin, otherWorkflowDefId)
      await actor.cleanup()
    }
  })

  test('unchanged bindings can be disabled or edited after the workflow is disabled or archived', async ({ request }) => {
    test.setTimeout(90_000)
    const admin = await getAuthToken(request, 'admin')
    const stamp = randomUUID()
    let workflowDefinitionId: string | null = null
    let processId: string | null = null
    const workflowKey = `qa-proc-13891-disable-${stamp}`

    try {
      workflowDefinitionId = await createWorkflowDefinitionFixture(request, admin, {
        workflowId: workflowKey,
        workflowName: `QA TC-AGENT-PROCDEF-009 disable ${stamp}`,
        version: 1,
        enabled: true,
        definition: callApiDefinition(),
      })
      const created = await apiRequest(request, 'POST', DEFINITIONS, {
        token: admin,
        data: {
          name: `TC-PROCDEF-009 disable ${stamp}`,
          description: 'before',
          workflowMode: 'workflow',
          workflowId: workflowKey,
          enabled: true,
          triggers: [{ kind: 'manual', enabled: true }],
        },
      })
      expect(created.status()).toBe(201)
      processId = (await readJsonSafe<{ id?: string }>(created))?.id ?? null
      expect(processId).toBeTruthy()

      const disabledWorkflow = await apiRequest(
        request,
        'PUT',
        `/api/workflows/definitions/${encodeURIComponent(workflowDefinitionId!)}`,
        { token: admin, data: { enabled: false } },
      )
      expect(disabledWorkflow.status(), 'workflow can be disabled').toBe(200)

      const beforeDisable = await readProcess(request, admin, processId!)
      const disableProcess = await apiRequest(request, 'PUT', DEFINITIONS, {
        token: admin,
        data: {
          id: processId,
          name: beforeDisable.name,
          description: beforeDisable.description ?? 'before',
          workflowMode: 'workflow',
          workflowId: workflowKey,
          enabled: false,
        },
      })
      expect(disableProcess.status(), 'disabling a process whose workflow is disabled succeeds').toBe(200)
      expect(await readProcess(request, admin, processId!)).toMatchObject({
        enabled: false,
        workflowId: workflowKey,
      })

      const editDescription = await apiRequest(request, 'PUT', DEFINITIONS, {
        token: admin,
        data: {
          id: processId,
          name: beforeDisable.name,
          description: 'after disable',
          workflowMode: 'workflow',
          workflowId: workflowKey,
          enabled: false,
        },
      })
      expect(editDescription.status(), 'editing description after the workflow is disabled succeeds').toBe(200)
      expect(await readProcess(request, admin, processId!)).toMatchObject({
        description: 'after disable',
        workflowId: workflowKey,
      })

      const archivedWorkflow = await apiRequest(
        request,
        'PUT',
        `/api/workflows/definitions/${encodeURIComponent(workflowDefinitionId!)}`,
        { token: admin, data: { lifecycle: 'archived' } },
      )
      expect(archivedWorkflow.status(), 'workflow can be archived').toBe(200)

      const editAfterArchive = await apiRequest(request, 'PUT', DEFINITIONS, {
        token: admin,
        data: {
          id: processId,
          name: beforeDisable.name,
          description: 'after archive',
          workflowMode: 'workflow',
          workflowId: workflowKey,
          enabled: false,
        },
      })
      expect(editAfterArchive.status(), 'editing a process whose workflow is archived succeeds').toBe(200)
      expect(await readProcess(request, admin, processId!)).toMatchObject({
        description: 'after archive',
        workflowId: workflowKey,
      })
    } finally {
      await deleteDefinitionIfExists(request, admin, processId)
      await deleteWorkflowDefinitionIfExists(request, admin, workflowDefinitionId)
    }
  })

  test('re-enabling or changing triggers/inputDefaults on an enabled workflow process requires start permission', async ({ request }) => {
    test.setTimeout(90_000)
    const admin = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenScope(admin)
    const stamp = randomUUID()
    const password = `QaProcess1!${stamp}`
    let workflowDefinitionId: string | null = null
    let processId: string | null = null
    const workflowKey = `qa-proc-13891-unchanged-${stamp}`

    await withCredentialIsolatedRequest(async (provisioning) => {
      const superadmin = await getAuthToken(provisioning, 'superadmin')
      const roleIds: string[] = []
      const userIds: string[] = []

      try {
        workflowDefinitionId = await createWorkflowDefinitionFixture(request, admin, {
          workflowId: workflowKey,
          workflowName: `QA TC-AGENT-PROCDEF-009 unchanged ${stamp}`,
          version: 1,
          enabled: true,
          definition: callApiDefinition(),
        })

        const initialTriggers = [{ kind: 'manual', requireFeatures: ['sales.orders.manage'] }]
        const created = await apiRequest(request, 'POST', DEFINITIONS, {
          token: admin,
          data: {
            name: `TC-PROCDEF-009 unchanged ${stamp}`,
            description: 'before',
            workflowMode: 'workflow',
            workflowId: workflowKey,
            enabled: false,
            triggers: initialTriggers,
            inputDefaults: { mode: 'safe' },
          },
        })
        expect(created.status()).toBe(201)
        processId = (await readJsonSafe<{ id?: string }>(created))?.id ?? null
        expect(processId).toBeTruthy()
        const initial = await readProcess(request, admin, processId!)

        const roleId = await createRoleFixture(provisioning, superadmin, {
          name: `qa-proc-13891-unchanged-${stamp}`,
          tenantId,
        })
        roleIds.push(roleId)
        await setRoleAclFeatures(provisioning, superadmin, {
          roleId,
          features: [
            'agent_orchestrator.proposals.view',
            'agent_orchestrator.processes.view',
            'agent_orchestrator.processes.manage',
            'workflows.definitions.view',
          ],
          organizations: [organizationId],
        })
        const email = `qa-proc-13891-unchanged-${stamp}@example.test`
        userIds.push(await createUserFixture(provisioning, superadmin, {
          email,
          password,
          organizationId,
          roles: [roleId],
        }))
        const manager = await getAuthToken(request, email, password)

        const reEnableDenied = await apiRequest(request, 'PUT', DEFINITIONS, {
          token: manager,
          data: {
            id: processId,
            name: initial.name,
            workflowMode: 'workflow',
            workflowId: workflowKey,
            enabled: true,
          },
        })
        expect(reEnableDenied.status(), 're-enabling without start permission is refused').toBe(403)
        expect((await readProcess(request, admin, processId!)).enabled).toBe(false)

        const enabledByAdmin = await apiRequest(request, 'PUT', DEFINITIONS, {
          token: admin,
          data: {
            id: processId,
            name: initial.name,
            workflowMode: 'workflow',
            workflowId: workflowKey,
            enabled: true,
          },
        })
        expect(enabledByAdmin.status(), 'admin with start permission can re-enable').toBe(200)

        const addEventTriggerDenied = await apiRequest(request, 'PUT', DEFINITIONS, {
          token: manager,
          data: {
            id: processId,
            name: initial.name,
            workflowMode: 'workflow',
            workflowId: workflowKey,
            enabled: true,
            triggers: [
              ...initialTriggers,
              { kind: 'event', eventPattern: 'customers.person.created', enabled: true },
            ],
          },
        })
        expect(addEventTriggerDenied.status(), 'adding event trigger without start permission is refused').toBe(403)

        const dropManualGateDenied = await apiRequest(request, 'PUT', DEFINITIONS, {
          token: manager,
          data: {
            id: processId,
            name: initial.name,
            workflowMode: 'workflow',
            workflowId: workflowKey,
            enabled: true,
            triggers: [{ kind: 'manual', requireFeatures: [] }],
          },
        })
        expect(dropManualGateDenied.status(), 'dropping manual requireFeatures without start permission is refused').toBe(403)

        const changeDefaultsDenied = await apiRequest(request, 'PUT', DEFINITIONS, {
          token: manager,
          data: {
            id: processId,
            name: initial.name,
            workflowMode: 'workflow',
            workflowId: workflowKey,
            enabled: true,
            inputDefaults: { mode: 'escalated' },
          },
        })
        expect(changeDefaultsDenied.status(), 'changing inputDefaults without start permission is refused').toBe(403)

        const metadataAllowed = await apiRequest(request, 'PUT', DEFINITIONS, {
          token: manager,
          data: {
            id: processId,
            name: initial.name,
            description: 'safe metadata update',
            workflowMode: 'workflow',
            workflowId: workflowKey,
            enabled: true,
            triggers: initialTriggers,
            inputDefaults: { mode: 'safe' },
          },
        })
        expect(metadataAllowed.status(), 'pure metadata edit without start permission still succeeds').toBe(200)

        const disableAllowed = await apiRequest(request, 'PUT', DEFINITIONS, {
          token: manager,
          data: {
            id: processId,
            name: initial.name,
            workflowMode: 'workflow',
            workflowId: workflowKey,
            enabled: false,
          },
        })
        expect(disableAllowed.status(), 'deactivating without start permission still succeeds').toBe(200)
        expect(await readProcess(request, admin, processId!)).toMatchObject({
          description: 'safe metadata update',
          enabled: false,
          inputDefaults: { mode: 'safe' },
        })
      } finally {
        await deleteDefinitionIfExists(request, admin, processId)
        await deleteWorkflowDefinitionIfExists(request, admin, workflowDefinitionId)
        for (const id of userIds) await deleteUserIfExists(provisioning, superadmin, id)
        for (const id of roleIds) await deleteRoleIfExists(provisioning, superadmin, id)
      }
    })
  })
})

/** @jest-environment node */

const findWorkflowDefinition = jest.fn()

jest.mock('@open-mercato/core/modules/workflows/lib/find-definition', () => ({
  findWorkflowDefinition: (...args: unknown[]) => findWorkflowDefinition(...args),
}))

import { authorizeProcessWorkflowStart } from '../lib/processes/workflowStart'

function makeCtx(input: {
  userId?: string | null
  held?: string[]
  rbacAvailable?: boolean
  workflowsAvailable?: boolean
  selectedOrganizationId?: string
  userHasAllFeatures?: jest.Mock
}) {
  const held = new Set(input.held ?? [])
  const userHasAllFeatures =
    input.userHasAllFeatures
    ?? jest.fn(async (_userId: string, features: string[]) =>
      features.every((feature) => held.has(feature)),
    )
  return {
    auth: input.userId === null ? null : { sub: input.userId ?? 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
    selectedOrganizationId: input.selectedOrganizationId ?? 'org-1',
    container: {
      hasRegistration: (token: string) =>
        token === 'workflowExecutor' ? input.workflowsAvailable !== false : true,
      resolve: (token: string) => {
        if (token === 'em') return {}
        if (token !== 'rbacService') throw new Error(`unexpected resolve(${token})`)
        if (input.rbacAvailable === false) throw new Error('[internal] rbacService not registered')
        return { userHasAllFeatures }
      },
    },
  } as never
}

describe('authorizeProcessWorkflowStart', () => {
  beforeEach(() => {
    findWorkflowDefinition.mockReset()
    findWorkflowDefinition.mockResolvedValue({ workflowId: 'admin-wf' })
  })

  it('refuses an unauthenticated author', async () => {
    const failure = await authorizeProcessWorkflowStart(makeCtx({ userId: null }), 'admin-wf')
    expect(failure?.status).toBe(403)
  })

  it('refuses an author who cannot start workflows', async () => {
    const failure = await authorizeProcessWorkflowStart(
      makeCtx({ held: ['agent_orchestrator.processes.manage'] }),
      'admin-wf',
    )
    expect(failure?.status).toBe(403)
    expect(findWorkflowDefinition).not.toHaveBeenCalled()
  })

  it('refuses a missing workflow', async () => {
    findWorkflowDefinition.mockResolvedValue(null)
    const failure = await authorizeProcessWorkflowStart(
      makeCtx({ held: ['workflows.instances.create'] }),
      'missing-wf',
    )
    expect(failure?.status).toBe(400)
  })

  it('refuses binding a reusable component workflow', async () => {
    findWorkflowDefinition.mockResolvedValue({ workflowId: 'reusable-comp', kind: 'component' })
    const failure = await authorizeProcessWorkflowStart(
      makeCtx({ held: ['workflows.instances.create'] }),
      'reusable-comp',
    )
    expect(failure?.status).toBe(400)
    expect(failure?.body.error).toContain('SUB_WORKFLOW')
  })

  it('allows an author who can start an existing workflow', async () => {
    const failure = await authorizeProcessWorkflowStart(
      makeCtx({ held: ['workflows.instances.create'] }),
      'admin-wf',
    )
    expect(failure).toBeNull()
  })

  it('fails closed when RBAC is unavailable', async () => {
    const failure = await authorizeProcessWorkflowStart(
      makeCtx({ held: ['workflows.instances.create'], rbacAvailable: false }),
      'admin-wf',
    )
    expect(failure?.status).toBe(503)
  })

  it('fails closed with 503 when the optional workflows module is unavailable', async () => {
    const failure = await authorizeProcessWorkflowStart(
      makeCtx({ held: ['workflows.instances.create'], workflowsAvailable: false }),
      'admin-wf',
    )
    expect(failure?.status).toBe(503)
    expect(findWorkflowDefinition).not.toHaveBeenCalled()
  })

  it('evaluates RBAC and workflow lookup in the explicit target scope instead of selectedOrganizationId', async () => {
    const userHasAllFeatures = jest.fn(async () => true)
    const failure = await authorizeProcessWorkflowStart(
      makeCtx({
        held: ['workflows.instances.create'],
        selectedOrganizationId: 'org-parent',
        userHasAllFeatures,
      }),
      'child-wf',
      { scope: { tenantId: 'tenant-1', organizationId: 'org-child' } },
    )
    expect(failure).toBeNull()
    expect(userHasAllFeatures).toHaveBeenCalledWith(
      'user-1',
      ['workflows.instances.create'],
      { tenantId: 'tenant-1', organizationId: 'org-child' },
    )
    expect(findWorkflowDefinition).toHaveBeenCalledWith(
      expect.anything(),
      { workflowId: 'child-wf', tenantId: 'tenant-1', organizationId: 'org-child' },
    )
  })

  it('checks only workflows.instances.create when verifyDefinition is false', async () => {
    const userHasAllFeatures = jest.fn(async () => true)
    const allowed = await authorizeProcessWorkflowStart(
      makeCtx({
        held: ['workflows.instances.create'],
        workflowsAvailable: false,
        userHasAllFeatures,
      }),
      'disabled-wf',
      { scope: { tenantId: 'tenant-1', organizationId: 'org-child' }, verifyDefinition: false },
    )
    expect(allowed).toBeNull()
    expect(userHasAllFeatures).toHaveBeenCalledWith(
      'user-1',
      ['workflows.instances.create'],
      { tenantId: 'tenant-1', organizationId: 'org-child' },
    )
    expect(findWorkflowDefinition).not.toHaveBeenCalled()

    const denied = await authorizeProcessWorkflowStart(
      makeCtx({ held: ['agent_orchestrator.processes.manage'], workflowsAvailable: false }),
      'disabled-wf',
      { scope: { tenantId: 'tenant-1', organizationId: 'org-child' }, verifyDefinition: false },
    )
    expect(denied?.status).toBe(403)
  })
})

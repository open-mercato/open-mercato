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
}) {
  const held = new Set(input.held ?? [])
  return {
    auth: input.userId === null ? null : { sub: input.userId ?? 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
    selectedOrganizationId: 'org-1',
    container: {
      resolve: (token: string) => {
        if (token === 'em') return { fork: () => ({}) }
        if (token !== 'rbacService') throw new Error(`unexpected resolve(${token})`)
        if (input.rbacAvailable === false) throw new Error('[internal] rbacService not registered')
        return {
          userHasAllFeatures: async (_userId: string, features: string[]) =>
            features.every((feature) => held.has(feature)),
        }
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
})

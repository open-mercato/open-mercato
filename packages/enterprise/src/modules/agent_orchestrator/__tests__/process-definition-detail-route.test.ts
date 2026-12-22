/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('../lib/requestOrganization', () => ({
  resolveRequestOrganizationId: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

jest.mock('../lib/processes/materializeAgentWorkflow', () => {
  const actual = jest.requireActual('../lib/processes/materializeAgentWorkflow')
  return { ...actual, readWorkflowFacts: jest.fn() }
})

import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveRequestOrganizationId } from '../lib/requestOrganization'
import { generatedWorkflowId, readWorkflowFacts } from '../lib/processes/materializeAgentWorkflow'
import { GET } from '../api/processes/[id]/route'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const DEFINITION_ID = '0b7f4c1e-8a52-4d0f-9a35-3f1a2b6c7d8e'
const WORKFLOW_ID = generatedWorkflowId(DEFINITION_ID)
const SINGLE_AGENT = { agentId: 'deals.health_check', onResult: { alwaysAsk: true }, outputMapping: null }

function definitionRow(workflowMode: 'single_agent' | 'workflow') {
  const row = {
    id: DEFINITION_ID,
    name: 'Deal health',
    workflowMode,
    workflowId: WORKFLOW_ID,
    triggers: [{ kind: 'manual' }],
    milestones: [],
    goal: null,
    tenantId: TENANT,
    organizationId: ORG,
    updatedAt: '2026-12-16T10:00:00.000Z',
  }
  return { ...row, toObject: () => ({ ...row }) }
}

async function getDetail() {
  const response = await GET(new Request(`http://localhost/api/agent_orchestrator/processes/${DEFINITION_ID}`), {
    params: Promise.resolve({ id: DEFINITION_ID }),
  })
  return { status: response.status, body: (await response.json()) as { definition: Record<string, unknown> } }
}

describe('GET /api/agent_orchestrator/processes/[id]', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    const em = { fork: () => em }
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ tenantId: TENANT, orgId: ORG, sub: 'user-1' })
    ;(createRequestContainer as jest.Mock).mockResolvedValue({ resolve: () => em })
    ;(resolveRequestOrganizationId as jest.Mock).mockResolvedValue(ORG)
  })

  it('returns the singleAgent and grant read back from the bound workflow, like the list does', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(definitionRow('single_agent'))
    ;(readWorkflowFacts as jest.Mock).mockResolvedValue(
      new Map([[WORKFLOW_ID, { singleAgent: SINGLE_AGENT, grantedFeatures: ['customers.people.view'] }]]),
    )

    const { status, body } = await getDetail()

    expect(status).toBe(200)
    expect(body.definition).toMatchObject({
      id: DEFINITION_ID,
      workflowMode: 'single_agent',
      workflowId: WORKFLOW_ID,
      singleAgent: SINGLE_AGENT,
      grantedFeatures: ['customers.people.view'],
      updatedAt: '2026-12-16T10:00:00.000Z',
    })
    expect(readWorkflowFacts).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      tenantId: TENANT,
      organizationId: ORG,
      workflowIds: [WORKFLOW_ID],
    })
  })

  it('returns null singleAgent and no grant when the workflow facts are unavailable', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(definitionRow('workflow'))
    ;(readWorkflowFacts as jest.Mock).mockResolvedValue(new Map())

    const { status, body } = await getDetail()

    expect(status).toBe(200)
    expect(body.definition).toMatchObject({ workflowMode: 'workflow', singleAgent: null, grantedFeatures: [] })
  })
})

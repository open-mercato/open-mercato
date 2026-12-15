/** @jest-environment node */
import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { GET as getRun } from '../api/runs/[id]/route'
import { POST as disposeProposal } from '../api/proposals/[id]/dispose/route'

const getAuthFromRequest = jest.fn()
const createRequestContainer = jest.fn()
const findOneWithDecryption = jest.fn()
const findWithDecryption = jest.fn()
const resolveScope = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainer(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveScope(...args),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const HOME_ORG = '22222222-2222-4222-8222-222222222222'
const SELECTED_ORG = '33333333-3333-4333-8333-333333333333'
const RUN_ID = '44444444-4444-4444-8444-444444444444'
const PROPOSAL_ID = '55555555-5555-4555-8555-555555555555'
const USER_ID = '66666666-6666-4666-8666-666666666666'

const execute = jest.fn()
const find = jest.fn(async () => [])

function selectOrganization(selectedId: string | null) {
  resolveScope.mockResolvedValue({
    selectedId,
    filterIds: selectedId ? [selectedId] : null,
    allowedIds: selectedId ? [HOME_ORG, selectedId] : null,
    tenantId: TENANT,
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  getAuthFromRequest.mockResolvedValue({ sub: USER_ID, tenantId: TENANT, orgId: HOME_ORG })
  createRequestContainer.mockResolvedValue({
    resolve: (token: string) => {
      if (token === 'em') return { fork: () => ({ find }) }
      if (token === 'commandBus') return { execute }
      return null
    },
  })
  findWithDecryption.mockResolvedValue([])
  findOneWithDecryption.mockImplementation(async (_em: unknown, _entity: unknown, where: { organizationId?: string }) =>
    where.organizationId === SELECTED_ORG
      ? { id: RUN_ID, agentId: 'deals.health_check', tenantId: TENANT, organizationId: SELECTED_ORG }
      : null,
  )
  execute.mockResolvedValue({ result: { proposalId: PROPOSAL_ID, disposition: 'rejected' } })
})

function runRequest() {
  return getRun(new Request(`http://localhost/api/agent_orchestrator/runs/${RUN_ID}`), {
    params: Promise.resolve({ id: RUN_ID }),
  })
}

function disposeRequest() {
  return disposeProposal(
    new Request(`http://localhost/api/agent_orchestrator/proposals/${PROPOSAL_ID}/dispose`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ disposition: 'rejected', reason: 'Not now' }),
    }),
    { params: Promise.resolve({ id: PROPOSAL_ID }) },
  )
}

describe('GET /api/agent_orchestrator/runs/:id — selected organization', () => {
  it('reads a run in the selected organization rather than the home organization', async () => {
    selectOrganization(SELECTED_ORG)
    const res = await runRequest()
    expect(res.status).toBe(200)
    const [, , where, , decryptionScope] = findOneWithDecryption.mock.calls[0]
    expect(where).toMatchObject({ id: RUN_ID, tenantId: TENANT, organizationId: SELECTED_ORG })
    expect(decryptionScope).toEqual({ tenantId: TENANT, organizationId: SELECTED_ORG })
  })

  it('falls back to the home organization when none is selected', async () => {
    selectOrganization(null)
    const res = await runRequest()
    expect(res.status).toBe(404)
    expect(findOneWithDecryption.mock.calls[0][2]).toMatchObject({ organizationId: HOME_ORG })
  })
})

describe('POST /api/agent_orchestrator/proposals/:id/dispose — selected organization', () => {
  it('disposes in the selected organization', async () => {
    selectOrganization(SELECTED_ORG)
    const res = await disposeRequest()
    expect(res.status).toBe(200)
    const [commandId, { input, ctx }] = execute.mock.calls[0]
    expect(commandId).toBe('agent_orchestrator.proposals.dispose')
    expect(input).toMatchObject({ proposalId: PROPOSAL_ID, tenantId: TENANT, organizationId: SELECTED_ORG, userId: USER_ID })
    expect(ctx.auth).toMatchObject({ orgId: SELECTED_ORG })
    expect(ctx.selectedOrganizationId).toBe(SELECTED_ORG)
    expect(ctx.organizationIds).toEqual([SELECTED_ORG])
  })

  it('rejects with 400 when no organization can be resolved', async () => {
    getAuthFromRequest.mockResolvedValue({ sub: USER_ID, tenantId: TENANT, orgId: null })
    selectOrganization(null)
    const res = await disposeRequest()
    expect(res.status).toBe(400)
    expect(execute).not.toHaveBeenCalled()
  })

  it('returns the interceptor refusal in the command response', async () => {
    selectOrganization(SELECTED_ORG)
    const body = { error: 'Action refused', code: 'example_policy' }
    execute.mockRejectedValueOnce(new CommandInterceptorError('Action refused', { status: 422, body }))

    const response = await disposeRequest()

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toEqual(body)
  })

  it('preserves the fallback for a rejection without a status', async () => {
    selectOrganization(SELECTED_ORG)
    const error = new CommandInterceptorError('Action refused')
    execute.mockRejectedValueOnce(error)

    await expect(disposeRequest()).rejects.toBe(error)
  })
})

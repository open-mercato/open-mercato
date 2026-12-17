/** @jest-environment node */
import { GET, metadata } from '../api/runs/[id]/actions/route'
import { buildRunActionCorrelationKeys, parseCorrelationKeys } from '../lib/identity/runActionCorrelation'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (_key: string, fallback: string) => fallback })),
}))

jest.mock('../lib/identity/userDisplayNames', () => ({
  ...jest.requireActual('../lib/identity/userDisplayNames'),
  loadUserDisplayNames: jest.fn(async () => ({})),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG = '44444444-4444-4444-8444-444444444444'
const RUN_ID = '33333333-3333-4333-8333-333333333333'
const PROPOSAL_A = '55555555-5555-4555-8555-555555555555'
const PROPOSAL_B = '66666666-6666-4666-8666-666666666666'
const AGENT_USER = '77777777-7777-4777-8777-777777777777'
const HUMAN = '88888888-8888-4888-8888-888888888888'
const INSTANCE = '99999999-9999-4999-8999-999999999999'
const OTHER_INSTANCE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

const RUN = { id: RUN_ID, tenantId: TENANT, organizationId: ORG, agentId: 'support.triage', agentVersion: 'sha256:0123456789abcdef' }

const ENTRY = {
  id: 'log-1',
  commandId: 'customers.deals.update',
  actionLabel: 'Update deal',
  resourceKind: 'customers.deal',
  resourceId: 'deal-1',
  actorUserId: AGENT_USER as string | null,
  onBehalfOfUserId: HUMAN as string | null,
  sourceKey: 'agent',
  correlationKeys: [`agentRunId:${RUN_ID}`, `proposalId:${PROPOSAL_A}`],
  createdAt: new Date('2026-10-28T10:00:00.000Z'),
  contextJson: { secret: 'not exposed' },
}

function makeRequest(query: Record<string, string> = {}) {
  const search = new URLSearchParams(query).toString()
  return new Request(`http://localhost/api/agent_orchestrator/runs/${RUN_ID}/actions${search ? `?${search}` : ''}`)
}

const params = Promise.resolve({ id: RUN_ID })

type ProposalRow = { id: string; runId: string; agentId: string; workflowInstanceId: string | null }

async function setup(options: {
  orgId?: string
  registered?: boolean
  proposals?: ProposalRow[]
  features?: string[]
  rbacService?: unknown
} = {}) {
  const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
  const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
  const { findOneWithDecryption } = await import('@open-mercato/shared/lib/encryption/find')
  const { loadUserDisplayNames } = await import('../lib/identity/userDisplayNames')
  ;(loadUserDisplayNames as jest.Mock).mockResolvedValue({ [AGENT_USER]: 'Agent principal' })
  ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: HUMAN, tenantId: TENANT, orgId: options.orgId ?? ORG })
  ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, _entity: unknown, where: Record<string, unknown>) => (
    where.organizationId === RUN.organizationId && where.tenantId === RUN.tenantId && where.id === RUN.id ? RUN : null
  ))
  const find = jest.fn(async () => options.proposals ?? [
    { id: PROPOSAL_A, runId: RUN_ID, agentId: 'support.triage', workflowInstanceId: INSTANCE },
    { id: PROPOSAL_B, runId: RUN_ID, agentId: 'support.triage', workflowInstanceId: INSTANCE },
  ])
  const listByCorrelationKeys = jest.fn(async () => ({ items: [ENTRY], total: 1 }))
  const registered = options.registered !== false
  const rbacService =
    'rbacService' in options
      ? options.rbacService
      : {
          loadAcl: jest.fn(async () => ({
            isSuperAdmin: false,
            features: options.features ?? ['auth.users.list', 'api_keys.view'],
            organizations: null,
          })),
        }
  ;(createRequestContainer as jest.Mock).mockResolvedValue({
    hasRegistration: (token: string) => token === 'actionLogService' && registered,
    resolve: (token: string) => {
      if (token === 'em') {
        return {
          find: jest.fn(async () => [
            { id: ORG, parentId: null, isActive: true },
            { id: OTHER_ORG, parentId: null, isActive: true },
          ]),
          fork: () => ({ find }),
        }
      }
      if (token === 'actionLogService') return { listByCorrelationKeys }
      if (token === 'rbacService') return rbacService
      return null
    },
  })
  return { find, listByCorrelationKeys, loadUserDisplayNames: loadUserDisplayNames as jest.Mock }
}

describe('GET /api/agent_orchestrator/runs/:id/actions', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('requires both the trace view and the tenant audit view features', () => {
    expect(metadata.GET.requireAuth).toBe(true)
    expect(metadata.GET.requireFeatures).toEqual(['agent_orchestrator.trace.view', 'audit_logs.view_tenant'])
  })

  it('lists entries correlated with the run and its proposals within the run scope', async () => {
    const { find, listByCorrelationKeys } = await setup()

    const res = await GET(makeRequest(), { params })

    expect(res.status).toBe(200)
    expect(find).toHaveBeenCalledWith(
      expect.anything(),
      { runId: RUN_ID, tenantId: TENANT, organizationId: ORG },
      { fields: ['id', 'runId', 'agentId', 'workflowInstanceId'] },
    )
    expect(listByCorrelationKeys).toHaveBeenCalledWith({
      tenantId: TENANT,
      organizationId: ORG,
      keys: [`agentRunId:${RUN_ID}`, `proposalId:${PROPOSAL_A}`, `proposalId:${PROPOSAL_B}`],
      page: 1,
      pageSize: 50,
    })
    const body = await res.json()
    expect(body).toEqual({
      items: [{
        id: 'log-1',
        commandId: 'customers.deals.update',
        actionLabel: 'Update deal',
        resourceKind: 'customers.deal',
        resourceId: 'deal-1',
        actorUserId: AGENT_USER,
        actorUserName: 'Agent principal',
        onBehalfOfUserId: HUMAN,
        onBehalfOfUserName: null,
        sourceKey: 'agent',
        correlation: { agentRunId: RUN_ID, proposalId: PROPOSAL_A },
        agentId: 'support.triage',
        agentVersion: 'sha256:0123456789abcdef',
        createdAt: '2026-10-28T10:00:00.000Z',
      }],
      total: 1,
      page: 1,
      pageSize: 50,
    })
  })

  it('resolves actor display names once per request from the listed entries only', async () => {
    const { loadUserDisplayNames } = await setup()

    await GET(makeRequest(), { params })

    expect(loadUserDisplayNames).toHaveBeenCalledTimes(1)
    const [, scope, ids] = loadUserDisplayNames.mock.calls[0]
    expect(scope).toEqual({ tenantId: TENANT, organizationId: ORG })
    expect([...ids]).toEqual([AGENT_USER, HUMAN])
  })

  it('returns null names when the page lists no user ids', async () => {
    const { listByCorrelationKeys, loadUserDisplayNames } = await setup()
    loadUserDisplayNames.mockResolvedValueOnce({})
    listByCorrelationKeys.mockResolvedValueOnce({
      items: [{ ...ENTRY, actorUserId: null, onBehalfOfUserId: null }],
      total: 1,
    })

    const res = await GET(makeRequest(), { params })
    const body = await res.json()

    expect([...loadUserDisplayNames.mock.calls[0][2]]).toEqual([null, null])
    expect(body.items[0]).toMatchObject({ actorUserName: null, onBehalfOfUserName: null })
  })

  it('prefers the agent and version stamped on the entry over the run record', async () => {
    const { listByCorrelationKeys } = await setup()
    listByCorrelationKeys.mockResolvedValueOnce({
      items: [{
        ...ENTRY,
        correlationKeys: [`agentRunId:${RUN_ID}`, 'agentId:support.triage', 'agentVersion:2.1.0'],
      }],
      total: 1,
    })

    const res = await GET(makeRequest(), { params })
    const body = await res.json()

    expect(body.items[0].agentId).toBe('support.triage')
    expect(body.items[0].agentVersion).toBe('2.1.0')
  })

  it('lists an effector write matched through a proposal only when the workflow instance verifies it', async () => {
    const { listByCorrelationKeys } = await setup()
    listByCorrelationKeys.mockResolvedValueOnce({
      items: [
        { ...ENTRY, id: 'effector-ok', correlationKeys: [`proposalId:${PROPOSAL_A}`, `workflowInstanceId:${INSTANCE}`] },
        { ...ENTRY, id: 'effector-forged', correlationKeys: [`proposalId:${PROPOSAL_A}`, `workflowInstanceId:${OTHER_INSTANCE}`] },
        { ...ENTRY, id: 'effector-unscoped', correlationKeys: [`proposalId:${PROPOSAL_A}`] },
      ],
      total: 3,
    })

    const body = await (await GET(makeRequest(), { params })).json()

    expect(body.items.map((item: { id: string }) => item.id)).toEqual(['effector-ok'])
    expect(body.items[0]).toMatchObject({ agentId: 'support.triage', agentVersion: 'sha256:0123456789abcdef' })
    expect(body.total).toBe(1)
  })

  it('keeps a write stamped with this run even when its proposal id is unverified', async () => {
    const { listByCorrelationKeys } = await setup()
    listByCorrelationKeys.mockResolvedValueOnce({
      items: [
        { ...ENTRY, id: 'run-write', correlationKeys: [`agentRunId:${RUN_ID}`, `proposalId:${PROPOSAL_B}`] },
        { ...ENTRY, id: 'forged', correlationKeys: [`proposalId:${PROPOSAL_B}`, `workflowInstanceId:${OTHER_INSTANCE}`] },
      ],
      total: 7,
    })

    const body = await (await GET(makeRequest(), { params })).json()

    expect(body.items.map((item: { id: string }) => item.id)).toEqual(['run-write'])
    expect(body.total).toBe(6)
  })

  it('returns 404 for a run outside the caller organization without querying the audit log', async () => {
    const { listByCorrelationKeys } = await setup({ orgId: OTHER_ORG })

    const res = await GET(makeRequest(), { params })

    expect(res.status).toBe(404)
    expect(listByCorrelationKeys).not.toHaveBeenCalled()
  })

  it('returns 404 for a non-uuid run id', async () => {
    await setup()

    const res = await GET(makeRequest(), { params: Promise.resolve({ id: 'nope' }) })

    expect(res.status).toBe(404)
  })

  it('rejects a page size above 100 and forwards an allowed page', async () => {
    const { listByCorrelationKeys } = await setup()

    const rejected = await GET(makeRequest({ pageSize: '101' }), { params })
    expect(rejected.status).toBe(400)

    const accepted = await GET(makeRequest({ page: '3', pageSize: '100' }), { params })
    expect(accepted.status).toBe(200)
    expect(listByCorrelationKeys).toHaveBeenCalledWith(expect.objectContaining({ page: 3, pageSize: 100 }))
  })

  it('returns an empty page when the audit log module is not available', async () => {
    await setup({ registered: false })

    const res = await GET(makeRequest(), { params })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ items: [], total: 0, page: 1, pageSize: 50 })
  })

  it('returns 401 when unauthenticated', async () => {
    await setup()
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue(null)

    const res = await GET(makeRequest(), { params })

    expect(res.status).toBe(401)
  })

  it('skips loadUserDisplayNames when caller lacks auth.users.list and api_keys.view', async () => {
    const { loadUserDisplayNames } = await setup({ features: ['agent_orchestrator.trace.view', 'audit_logs.view_tenant'] })

    const res = await GET(makeRequest(), { params })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(loadUserDisplayNames).not.toHaveBeenCalled()
    expect(body.items[0].actorUserName).toBeNull()
    expect(body.items[0].onBehalfOfUserName).toBeNull()
  })

  it('passes narrowed display-name access flags when only api_keys.view is granted', async () => {
    const { loadUserDisplayNames } = await setup({ features: ['api_keys.view'] })

    const res = await GET(makeRequest(), { params })
    expect(res.status).toBe(200)
    expect(loadUserDisplayNames).toHaveBeenCalledWith(
      expect.anything(),
      { tenantId: TENANT, organizationId: ORG },
      [AGENT_USER, HUMAN],
      { includeUsers: false, includeApiKeys: true },
    )
  })
})

describe('run action correlation keys', () => {
  it('builds the run key first and de-duplicates proposal keys', () => {
    expect(buildRunActionCorrelationKeys(RUN_ID, [PROPOSAL_A, PROPOSAL_A])).toEqual([
      `agentRunId:${RUN_ID}`,
      `proposalId:${PROPOSAL_A}`,
    ])
  })

  it('parses key:value pairs, keeps the first value per key and skips malformed entries', () => {
    expect(parseCorrelationKeys(['agentRunId:a', 'agentRunId:b', 'broken', ':x', 'y:', 'workflowInstanceId:w:1'])).toEqual({
      agentRunId: 'a',
      workflowInstanceId: 'w:1',
    })
    expect(parseCorrelationKeys(null)).toEqual({})
  })
})

/** @jest-environment node */
import { GET } from '../api/runs/[id]/route'
import { mapRunDetail } from '../components/types'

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
const RUN_ID = '33333333-3333-4333-8333-333333333333'
const REVIEWER = '44444444-4444-4444-8444-444444444444'
const INVOKER = '55555555-5555-4555-8555-555555555555'
const OWNER = '77777777-7777-4777-8777-777777777777'
const UNNAMED = '88888888-8888-4888-8888-888888888888'
const LEGACY_MANIFEST_USER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const PROPOSAL = {
  id: '66666666-6666-4666-8666-666666666666',
  agentId: 'deals.health_check',
  runId: RUN_ID,
  payload: {
    actions: [{ type: 'set_stage', payload: { stage: 'nurture' } }],
    confidence: 0.85,
    rationale: 'Engagement recency and stage age sit inside the auto-nurture range.',
  },
  disposition: 'pending',
}

function makeRequest() {
  return new Request(`http://localhost/api/agent_orchestrator/runs/${RUN_ID}`)
}

const params = Promise.resolve({ id: RUN_ID })

async function setup(
  proposals: unknown[],
  spans: unknown[] = [],
  options: { features?: string[]; rbacService?: unknown } = {},
  runFields: Record<string, unknown> = {},
) {
  const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
  const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
  const { findOneWithDecryption, findWithDecryption } = await import('@open-mercato/shared/lib/encryption/find')
  ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user', tenantId: TENANT, orgId: ORG })
  ;(findOneWithDecryption as jest.Mock).mockResolvedValue({
    id: RUN_ID,
    agentId: 'deals.health_check',
    tenantId: TENANT,
    organizationId: ORG,
    ...runFields,
  })
  ;(findWithDecryption as jest.Mock).mockImplementation(
    async (_em: unknown, entity: { name?: string }) => (entity?.name === 'AgentProposal' ? proposals : []),
  )
  const find = jest.fn(async (entity: { name?: string }) => (entity?.name === 'AgentSpan' ? spans : []))
  const rbacService =
    'rbacService' in options
      ? options.rbacService
      : {
          loadAcl: jest.fn(async () => ({
            isSuperAdmin: false,
            features: [...(options.features ?? ['auth.users.list', 'api_keys.view']), 'agent_orchestrator.trace.view_content'],
            organizations: null,
          })),
        }
  ;(createRequestContainer as jest.Mock).mockResolvedValue({
    resolve: (token: string) => {
      if (token === 'em') return { find: jest.fn(async () => [{ id: ORG, parentId: null, isActive: true }]), fork: () => ({ find }) }
      if (token === 'rbacService') return rbacService
      return null
    },
  })
  return { find, findWithDecryption: findWithDecryption as jest.Mock }
}

describe('GET /api/agent_orchestrator/runs/:id — proposals (reasoning) in run detail', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('returns the run detail with its proposals read through decryption', async () => {
    const { findWithDecryption } = await setup([PROPOSAL])
    const res = await GET(makeRequest(), { params })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.proposals).toHaveLength(1)
    expect(body.proposals[0]).toMatchObject({ id: PROPOSAL.id, runId: RUN_ID })
    const proposalCall = findWithDecryption.mock.calls.find(
      (call) => (call[1] as { name?: string })?.name === 'AgentProposal',
    )
    expect(proposalCall).toBeDefined()
    expect(proposalCall![2]).toMatchObject({ runId: RUN_ID, tenantId: TENANT, deletedAt: null })
    expect(proposalCall![3]).toMatchObject({ orderBy: { createdAt: 'asc' } })
    expect(proposalCall![4]).toMatchObject({ tenantId: TENANT, organizationId: ORG })
  })

  it('returns proposals: [] when the run has none', async () => {
    await setup([])
    const res = await GET(makeRequest(), { params })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.proposals).toEqual([])
  })

  it('maps the persisted payload.rationale onto the proposal view', async () => {
    await setup([PROPOSAL])
    const res = await GET(makeRequest(), { params })
    const body = await res.json()
    const detail = mapRunDetail(body)
    expect(detail).not.toBeNull()
    expect(detail!.proposals).toHaveLength(1)
    expect(detail!.proposals[0].rationale).toBe(
      'Engagement recency and stage age sit inside the auto-nurture range.',
    )
  })

  it('still 404s an unknown run without querying proposals', async () => {
    const { findWithDecryption } = await setup([PROPOSAL])
    const { findOneWithDecryption } = await import('@open-mercato/shared/lib/encryption/find')
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(null)
    const res = await GET(makeRequest(), { params })
    expect(res.status).toBe(404)
    const proposalCall = findWithDecryption.mock.calls.find(
      (call) => (call[1] as { name?: string })?.name === 'AgentProposal',
    )
    expect(proposalCall).toBeUndefined()
  })

  it('adds the server-resolved disposition user name next to dispositionByUserId', async () => {
    const { loadUserDisplayNames } = await import('../lib/identity/userDisplayNames')
    ;(loadUserDisplayNames as jest.Mock).mockResolvedValueOnce({ [REVIEWER]: 'Case reviewer' })
    await setup([
      { ...PROPOSAL, disposition: 'approved', dispositionByUserId: REVIEWER, dispositionRule: null },
      { ...PROPOSAL, id: '99999999-9999-4999-8999-999999999999', disposition: 'auto_approved', dispositionByUserId: null, dispositionRule: 'threshold' },
      { ...PROPOSAL, id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', disposition: 'rejected', dispositionByUserId: UNNAMED, dispositionRule: null },
    ])
    const res = await GET(makeRequest(), { params })
    const body = await res.json()
    expect(body.proposals.map((proposal: { dispositionByUserId: string | null; dispositionByName: string | null }) => [proposal.dispositionByUserId, proposal.dispositionByName])).toEqual([
      [REVIEWER, 'Case reviewer'],
      [null, null],
      [UNNAMED, null],
    ])
    expect(loadUserDisplayNames).toHaveBeenCalledTimes(1)
    const [, scope, ids] = (loadUserDisplayNames as jest.Mock).mock.calls[0]
    expect(scope).toEqual({ tenantId: TENANT, organizationId: ORG })
    expect([...ids]).toEqual([REVIEWER, null, UNNAMED, undefined, undefined, undefined, undefined])
    const detail = mapRunDetail(body)
    expect(detail!.proposals[0].dispositionByName).toBe('Case reviewer')
    expect(detail!.proposals[1].dispositionByName).toBeNull()
  })

  it('resolves the run invoker and principal user names from the run columns, not the manifest span', async () => {
    const { loadUserDisplayNames } = await import('../lib/identity/userDisplayNames')
    ;(loadUserDisplayNames as jest.Mock).mockResolvedValueOnce({ [INVOKER]: 'Ada Operator', [OWNER]: 'API key: ci' })
    await setup(
      [],
      [{
        id: 'span-1',
        name: 'run.manifest',
        kind: 'system',
        sequence: 0,
        attributes: {
          'om.invoker': { kind: 'user', userId: LEGACY_MANIFEST_USER, apiKeyId: null, ownerUserId: null },
        },
      }],
      {},
      {
        invokerKind: 'user',
        invokerUserId: INVOKER,
        invokerOwnerUserId: OWNER,
        principalId: 'principal-1',
        principalUserId: UNNAMED,
        onBehalfOfUserId: INVOKER,
      },
    )
    const res = await GET(makeRequest(), { params })
    const body = await res.json()
    expect(body.manifestUserNames).toEqual({ [INVOKER]: 'Ada Operator', [OWNER]: 'API key: ci' })
    const [, scope, ids] = (loadUserDisplayNames as jest.Mock).mock.calls[0]
    expect(scope).toEqual({ tenantId: TENANT, organizationId: ORG })
    expect([...ids]).toEqual([INVOKER, OWNER, UNNAMED, INVOKER])
    expect([...ids]).not.toContain(LEGACY_MANIFEST_USER)
    expect(mapRunDetail(body)!.manifestUserNames).toEqual({ [INVOKER]: 'Ada Operator', [OWNER]: 'API key: ci' })
  })

  it('leaves names empty when the run references no named user', async () => {
    await setup([{ ...PROPOSAL, dispositionByUserId: null, dispositionRule: 'threshold' }])
    const res = await GET(makeRequest(), { params })
    const body = await res.json()
    expect(body.proposals[0].dispositionByName).toBeNull()
    expect(body.manifestUserNames).toEqual({})
  })

  it('skips user/API-key display name resolution when caller lacks auth.users.list and api_keys.view', async () => {
    const { loadUserDisplayNames } = await import('../lib/identity/userDisplayNames')
    await setup([{ ...PROPOSAL, disposition: 'approved', dispositionByUserId: REVIEWER }], [], { features: ['agent_orchestrator.trace.view'] })
    const res = await GET(makeRequest(), { params })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(loadUserDisplayNames).not.toHaveBeenCalled()
    expect(body.proposals[0].dispositionByName).toBeNull()
    expect(body.manifestUserNames).toEqual({})
  })

  it('fails closed when rbacService is unavailable and passes partial feature flags through', async () => {
    const { loadUserDisplayNames } = await import('../lib/identity/userDisplayNames')
    await setup([{ ...PROPOSAL, disposition: 'approved', dispositionByUserId: REVIEWER }], [], { rbacService: null })
    const resMissing = await GET(makeRequest(), { params })
    expect(resMissing.status).toBe(200)
    expect(loadUserDisplayNames).not.toHaveBeenCalled()

    await setup([{ ...PROPOSAL, disposition: 'approved', dispositionByUserId: REVIEWER }], [], { features: ['auth.users.list'] })
    const resPartial = await GET(makeRequest(), { params })
    expect(resPartial.status).toBe(200)
    expect(loadUserDisplayNames).toHaveBeenCalledWith(
      expect.anything(),
      { tenantId: TENANT, organizationId: ORG },
      expect.anything(),
      { includeUsers: true, includeApiKeys: false },
    )
  })
})

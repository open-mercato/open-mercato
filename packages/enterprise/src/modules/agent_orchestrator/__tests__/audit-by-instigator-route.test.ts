/** @jest-environment node */
import { GET } from '../api/audit/by-instigator/[humanUserId]/route'
import { AgentProposal, AgentRun } from '../data/entities'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

jest.mock('../lib/identity/userDisplayNames', () => ({
  ...jest.requireActual('../lib/identity/userDisplayNames'),
  loadUserDisplayNames: jest.fn(async () => ({})),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: jest.fn(async ({ auth }: { auth: { tenantId: string; orgId: string | null } }) => ({
    organizationId: auth.orgId,
    scope: {
      selectedId: auth.orgId,
      filterIds: auth.orgId ? [auth.orgId] : null,
      allowedIds: null,
      tenantId: auth.tenantId,
    },
    allowedOrganizationIds: null,
  })),
}))

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const HUMAN = '44444444-4444-4444-8444-444444444444'
const AGENT_USER = '55555555-5555-4555-8555-555555555555'
const OTHER_HUMAN = '66666666-6666-4666-8666-666666666666'

type Row = {
  id: string
  command_id: string | null
  action_type: string | null
  action_label: string | null
  source_key: string | null
  resource_kind: string | null
  resource_id: string | null
  actor_user_id: string | null
  on_behalf_of_user_id: string | null
  created_at: Date
  tenant_id: string | null
  organization_id: string | null
  deleted_at: Date | null
  correlation_keys?: string[] | null
}

/**
 * Minimal in-memory kysely fake for `action_logs`: it records the where-predicates
 * the route applies (equality + the actor/obo OR group) and filters the seeded rows
 * accordingly, so the test exercises the route's real org-scope + direct/via-agent
 * union logic without a database.
 */
function createKyselyFake(rows: Row[]) {
  type Pred = (row: Row) => boolean
  const preds: Pred[] = []

  const expressionBuilder = {
    or(list: Pred[]): Pred {
      return (row: Row) => list.some((fn) => fn(row))
    },
    and(list: Pred[]): Pred {
      return (row: Row) => list.every((fn) => fn(row))
    },
  }

  function makeColumnPred(column: string, op: string, value: unknown): Pred {
    const key = column.replace('action_logs.', '') as keyof Row
    return (row: Row) => {
      const cell = row[key]
      if (op === 'is') return cell === null
      if (op === '=') return cell === value
      if (op === 'in') return Array.isArray(value) && value.includes(cell)
      return false
    }
  }

  const builder: Record<string, unknown> = {
    selectFrom() {
      return builder
    },
    select() {
      return builder
    },
    where(arg: unknown, op?: string, value?: unknown): unknown {
      if (typeof arg === 'function') {
        const eb = (column: string, innerOp: string, innerValue: unknown) =>
          makeColumnPred(column, innerOp, innerValue)
        ;(eb as Record<string, unknown>).or = expressionBuilder.or
        ;(eb as Record<string, unknown>).and = expressionBuilder.and
        preds.push((arg as (b: typeof eb) => Pred)(eb as never))
      } else {
        preds.push(makeColumnPred(arg as string, op as string, value))
      }
      return builder
    },
    orderBy() {
      return builder
    },
    limit() {
      return builder
    },
    async execute() {
      const matched = rows.filter((row) => preds.every((fn) => fn(row)))
      return matched.map((row) => ({
        id: row.id,
        commandId: row.command_id,
        actionType: row.action_type,
        actionLabel: row.action_label,
        sourceKey: row.source_key,
        resourceKind: row.resource_kind,
        resourceId: row.resource_id,
        actorUserId: row.actor_user_id,
        onBehalfOfUserId: row.on_behalf_of_user_id,
        createdAt: row.created_at,
        correlationKeys: row.correlation_keys ?? null,
      }))
    },
  }
  return builder
}

function seedRow(overrides: Partial<Row>): Row {
  return {
    id: 'row-1',
    command_id: 'customers.update_deal',
    action_type: 'edit',
    action_label: 'Update deal',
    source_key: 'ui',
    resource_kind: 'deal',
    resource_id: 'deal-1',
    actor_user_id: HUMAN,
    on_behalf_of_user_id: null,
    created_at: new Date('2026-06-25T10:00:00.000Z'),
    tenant_id: TENANT_A,
    organization_id: ORG_A,
    deleted_at: null,
    ...overrides,
  }
}

type RunRow = { id: string; agentId: string; agentVersion: string | null; organizationId: string }
type ProposalRow = { id: string; runId: string; agentId: string; workflowInstanceId: string | null; organizationId: string }

const rbacService = {
  userHasAllFeatures: jest.fn(async () => false),
  resolveFeatureOrganizationAccess: jest.fn(async () => ({ unrestricted: false, organizationIds: [] })),
}

async function setup(
  rows: Row[],
  decrypt: (row: Row) => Partial<Row> = () => ({}),
  runs: RunRow[] = [],
  proposals: ProposalRow[] = [],
) {
  const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
  const { findWithDecryption } = await import('@open-mercato/shared/lib/encryption/find')
  ;(findWithDecryption as jest.Mock).mockImplementation(
    async (_em: unknown, entity: unknown, where: { id: { $in: string[] }; organizationId?: string }) =>
      entity === AgentRun || entity === AgentProposal
        ? (entity === AgentRun ? runs : proposals).filter(
            (record) => where.id.$in.includes(record.id) && (!where.organizationId || record.organizationId === where.organizationId),
          )
        : rows
        .filter((row) => where.id.$in.includes(row.id))
        .map((row) => {
          const plain = { ...row, ...decrypt(row) }
          return { id: plain.id, commandId: plain.command_id, actionLabel: plain.action_label }
        }),
  )
  const kysely = createKyselyFake(rows)
  ;(createRequestContainer as jest.Mock).mockResolvedValue({
    resolve: (token: string) => {
      if (token === 'em') return { fork: () => ({ getKysely: () => kysely }) }
      if (token === 'rbacService') return rbacService
      return null
    },
  })
}

function makeRequest() {
  return new Request(`http://localhost/api/agent_orchestrator/audit/by-instigator/${HUMAN}`, { method: 'GET' })
}

const params = Promise.resolve({ humanUserId: HUMAN })

describe('GET /api/agent_orchestrator/audit/by-instigator/:humanUserId', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    rbacService.userHasAllFeatures.mockResolvedValue(false)
    rbacService.resolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: false, organizationIds: [] })
  })

  it('returns 403 for another user\'s chain when the caller lacks audit_logs.view_tenant', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { loadUserDisplayNames } = await import('../lib/identity/userDisplayNames')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: OTHER_HUMAN, tenantId: TENANT_A, orgId: ORG_A })
    await setup([seedRow({ id: 'direct-1', actor_user_id: HUMAN })])

    const res = await GET(makeRequest(), { params })

    expect(res.status).toBe(403)
    expect(loadUserDisplayNames).not.toHaveBeenCalled()
    expect(rbacService.userHasAllFeatures).toHaveBeenCalledWith(OTHER_HUMAN, ['audit_logs.view_tenant'], {
      tenantId: TENANT_A,
      organizationId: ORG_A,
    })
  })

  it('returns another user\'s chain when the caller holds audit_logs.view_tenant in the read organization', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: OTHER_HUMAN, tenantId: TENANT_A, orgId: ORG_A })
    rbacService.userHasAllFeatures.mockResolvedValue(true)
    await setup([seedRow({ id: 'direct-1', actor_user_id: HUMAN })])

    const res = await GET(makeRequest(), { params })

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items.map((item: { id: string }) => item.id)).toEqual(['direct-1'])
  })

  it('denies another user\'s tenant-wide chain unless the view_tenant grant is unrestricted', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: OTHER_HUMAN, tenantId: TENANT_A, orgId: null })
    rbacService.userHasAllFeatures.mockResolvedValue(true)
    await setup([seedRow({ id: 'direct-1', actor_user_id: HUMAN })])

    expect((await GET(makeRequest(), { params })).status).toBe(403)

    rbacService.resolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: true, organizationIds: [] })
    expect((await GET(makeRequest(), { params })).status).toBe(200)
  })

  it('serves the caller\'s own chain without consulting audit_logs.view_tenant', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: HUMAN, tenantId: TENANT_A, orgId: ORG_A })
    await setup([seedRow({ id: 'direct-1', actor_user_id: HUMAN })])

    expect((await GET(makeRequest(), { params })).status).toBe(200)
    expect(rbacService.userHasAllFeatures).not.toHaveBeenCalledWith(
      expect.anything(),
      ['audit_logs.view_tenant'],
      expect.anything(),
    )
  })

  it('returns actions a human caused directly AND via agents, tagged accordingly', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: HUMAN, tenantId: TENANT_A, orgId: ORG_A })

    await setup([
      // direct: human is the actor
      seedRow({ id: 'direct-1', actor_user_id: HUMAN, on_behalf_of_user_id: null }),
      // via-agent: agent is the actor, human is on-behalf-of, source agent
      seedRow({
        id: 'agent-1',
        actor_user_id: AGENT_USER,
        on_behalf_of_user_id: HUMAN,
        source_key: 'agent',
      }),
      // unrelated: another human's direct action — must NOT appear
      seedRow({ id: 'other-1', actor_user_id: OTHER_HUMAN, on_behalf_of_user_id: null }),
    ])

    const res = await GET(makeRequest(), { params })
    expect(res.status).toBe(200)
    const body = await res.json()

    expect(body.humanUserId).toBe(HUMAN)
    const ids = body.items.map((i: { id: string }) => i.id).sort()
    expect(ids).toEqual(['agent-1', 'direct-1'])

    const direct = body.items.find((i: { id: string }) => i.id === 'direct-1')
    const viaAgent = body.items.find((i: { id: string }) => i.id === 'agent-1')
    expect(direct.via).toBe('direct')
    expect(viaAgent.via).toBe('via_agent')
    expect(viaAgent.actorUserId).toBe(AGENT_USER)
    expect(viaAgent.onBehalfOfUserId).toBe(HUMAN)
    expect(viaAgent.sourceKey).toBe('agent')
    expect(direct.agentRunId).toBeNull()
    expect(direct.proposalId).toBeNull()
  })

  it('exposes the run correlation and a proposal id verified through that run', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: HUMAN, tenantId: TENANT_A, orgId: ORG_A })
    const runId = '77777777-7777-4777-8777-777777777777'
    const proposalId = '88888888-8888-4888-8888-888888888888'

    await setup(
      [
        seedRow({
          id: 'agent-1',
          actor_user_id: AGENT_USER,
          on_behalf_of_user_id: HUMAN,
          correlation_keys: [`agentRunId:${runId}`, `proposalId:${proposalId}`],
        }),
        seedRow({
          id: 'agent-2',
          actor_user_id: AGENT_USER,
          on_behalf_of_user_id: HUMAN,
          correlation_keys: [`agentRunId:${runId}`, 'proposalId:99999999-9999-4999-8999-999999999999'],
        }),
      ],
      () => ({}),
      [{ id: runId, agentId: 'support.triage', agentVersion: 'v1', organizationId: ORG_A }],
      [{ id: proposalId, runId, agentId: 'support.triage', workflowInstanceId: null, organizationId: ORG_A }],
    )

    const res = await GET(makeRequest(), { params })
    const body = await res.json()
    const byId = new Map(body.items.map((item: { id: string }) => [item.id, item]))

    expect(byId.get('agent-1')).toMatchObject({ agentRunId: runId, proposalId })
    expect(byId.get('agent-2')).toMatchObject({ agentRunId: runId, proposalId: null })
  })

  it('returns the agent and version stamped on an entry without loading its run', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: HUMAN, tenantId: TENANT_A, orgId: ORG_A })
    const { findWithDecryption } = await import('@open-mercato/shared/lib/encryption/find')
    const runId = '77777777-7777-4777-8777-777777777777'

    await setup([
      seedRow({
        id: 'stamped-1',
        correlation_keys: [`agentRunId:${runId}`, 'agentId:support.triage', 'agentVersion:sha256:0123456789abcdef'],
      }),
    ])

    const body = await (await GET(makeRequest(), { params })).json()

    expect(body.items[0]).toMatchObject({
      agentRunId: runId,
      agentId: 'support.triage',
      agentVersion: 'sha256:0123456789abcdef',
      via: 'direct',
    })
    expect((findWithDecryption as jest.Mock).mock.calls.some((call) => call[1] === AgentRun)).toBe(false)
  })

  it('reads the agent and version from the run, in the caller org, for an entry that predates the stamp', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: HUMAN, tenantId: TENANT_A, orgId: ORG_A })
    const { findWithDecryption } = await import('@open-mercato/shared/lib/encryption/find')
    const runId = '77777777-7777-4777-8777-777777777777'
    const foreignRunId = '99999999-9999-4999-8999-999999999999'

    await setup(
      [
        seedRow({ id: 'legacy-1', correlation_keys: [`agentRunId:${runId}`] }),
        seedRow({ id: 'legacy-2', correlation_keys: [`agentRunId:${foreignRunId}`] }),
        seedRow({ id: 'human-1', correlation_keys: null }),
      ],
      () => ({}),
      [
        { id: runId, agentId: 'support.triage', agentVersion: 'sha256:0123456789abcdef', organizationId: ORG_A },
        { id: foreignRunId, agentId: 'other.agent', agentVersion: 'v9', organizationId: ORG_B },
      ],
    )

    const body = await (await GET(makeRequest(), { params })).json()
    const byId = new Map(body.items.map((item: { id: string }) => [item.id, item]))

    expect(byId.get('legacy-1')).toMatchObject({ agentId: 'support.triage', agentVersion: 'sha256:0123456789abcdef' })
    expect(byId.get('legacy-2')).toMatchObject({ agentId: null, agentVersion: null })
    expect(byId.get('human-1')).toMatchObject({ agentId: null, agentVersion: null })
    const runCall = (findWithDecryption as jest.Mock).mock.calls.find((call) => call[1] === AgentRun)
    expect(runCall?.[2]).toMatchObject({ tenantId: TENANT_A, organizationId: ORG_A })
  })

  it('attributes an effector write only through a proposal of the same workflow instance', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: HUMAN, tenantId: TENANT_A, orgId: ORG_A })
    const runId = '77777777-7777-4777-8777-777777777777'
    const proposalId = '88888888-8888-4888-8888-888888888888'
    const instanceId = '99999999-9999-4999-8999-999999999999'
    const otherInstanceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

    await setup(
      [
        seedRow({ id: 'effector-ok', correlation_keys: [`proposalId:${proposalId}`, `workflowInstanceId:${instanceId}`] }),
        seedRow({ id: 'effector-forged', correlation_keys: [`proposalId:${proposalId}`, `workflowInstanceId:${otherInstanceId}`] }),
      ],
      () => ({}),
      [{ id: runId, agentId: 'support.triage', agentVersion: 'sha256:0123456789abcdef', organizationId: ORG_A }],
      [{ id: proposalId, runId, agentId: 'support.triage', workflowInstanceId: instanceId, organizationId: ORG_A }],
    )

    const body = await (await GET(makeRequest(), { params })).json()
    const byId = new Map(body.items.map((item: { id: string }) => [item.id, item]))

    expect(byId.get('effector-ok')).toMatchObject({
      proposalId,
      agentRunId: null,
      agentId: 'support.triage',
      agentVersion: 'sha256:0123456789abcdef',
    })
    expect(byId.get('effector-forged')).toMatchObject({ proposalId: null, agentId: null, agentVersion: null })
  })

  it('is org-scoped: a row in another org for the same human is excluded (tenant isolation)', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    // Caller authenticated in org A.
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: HUMAN, tenantId: TENANT_A, orgId: ORG_A })

    await setup([
      seedRow({ id: 'orgA-direct', organization_id: ORG_A, actor_user_id: HUMAN }),
      // Same human appears on an org-B row — must be filtered out by org scope.
      seedRow({ id: 'orgB-agent', organization_id: ORG_B, actor_user_id: AGENT_USER, on_behalf_of_user_id: HUMAN }),
    ])

    const res = await GET(makeRequest(), { params })
    expect(res.status).toBe(200)
    const body = await res.json()
    const ids = body.items.map((i: { id: string }) => i.id)
    expect(ids).toEqual(['orgA-direct'])
  })

  it('returns decrypted command id and label instead of the raw encrypted columns', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: HUMAN, tenantId: TENANT_A, orgId: ORG_A })
    const { findWithDecryption } = await import('@open-mercato/shared/lib/encryption/find')

    await setup(
      [seedRow({ id: 'enc-1', command_id: 'iv:tag:cipher:v1', action_label: 'iv2:tag2:cipher2:v1' })],
      () => ({ command_id: 'customers.update_deal', action_label: 'Update deal' }),
    )

    const res = await GET(makeRequest(), { params })
    const body = await res.json()

    expect(body.items[0]).toMatchObject({ commandId: 'customers.update_deal', actionLabel: 'Update deal' })
    expect(findWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { id: { $in: ['enc-1'] }, tenantId: TENANT_A },
      undefined,
      { tenantId: TENANT_A, organizationId: ORG_A },
    )
  })

  it('resolves instigator, actor and on-behalf-of display names server-side when caller has auth.users.list', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { loadUserDisplayNames } = await import('../lib/identity/userDisplayNames')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: HUMAN, tenantId: TENANT_A, orgId: ORG_A })
    rbacService.userHasAllFeatures.mockImplementation(async (_sub: string, features: string[]) =>
      features.includes('auth.users.list'),
    )
    ;(loadUserDisplayNames as jest.Mock).mockResolvedValueOnce({
      [HUMAN]: 'Taylor Auditor',
      [AGENT_USER]: 'agent@example.test',
    })
    await setup([
      seedRow({ id: 'direct-1', actor_user_id: HUMAN, on_behalf_of_user_id: null }),
      seedRow({ id: 'agent-1', actor_user_id: AGENT_USER, on_behalf_of_user_id: HUMAN, source_key: 'agent' }),
    ])

    const res = await GET(makeRequest(), { params })
    expect(res.status).toBe(200)
    const body = await res.json()

    expect(body.humanUserName).toBe('Taylor Auditor')
    const byId = new Map(body.items.map((item: { id: string }) => [item.id, item]))
    expect(byId.get('direct-1')).toMatchObject({
      actorUserName: 'Taylor Auditor',
      onBehalfOfUserName: null,
    })
    expect(byId.get('agent-1')).toMatchObject({
      actorUserName: 'agent@example.test',
      onBehalfOfUserName: 'Taylor Auditor',
    })
    expect(loadUserDisplayNames).toHaveBeenCalledTimes(1)
    const [, scope, ids, options] = (loadUserDisplayNames as jest.Mock).mock.calls[0]
    expect(scope).toEqual({ tenantId: TENANT_A, organizationId: ORG_A })
    expect([...ids]).toEqual([HUMAN, HUMAN, null, AGENT_USER, HUMAN])
    expect(options).toEqual({ includeUsers: true, includeApiKeys: false })
  })

  it('skips loadUserDisplayNames and returns null display names when caller lacks auth.users.list and api_keys.view', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { loadUserDisplayNames } = await import('../lib/identity/userDisplayNames')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: OTHER_HUMAN, tenantId: TENANT_A, orgId: ORG_A })
    rbacService.userHasAllFeatures.mockImplementation(async (_sub: string, features: string[]) =>
      features.includes('audit_logs.view_tenant'),
    )
    await setup([
      seedRow({ id: 'direct-1', actor_user_id: HUMAN, on_behalf_of_user_id: null }),
      seedRow({ id: 'agent-1', actor_user_id: AGENT_USER, on_behalf_of_user_id: HUMAN, source_key: 'agent' }),
    ])

    const res = await GET(makeRequest(), { params })
    expect(res.status).toBe(200)
    const body = await res.json()

    expect(loadUserDisplayNames).not.toHaveBeenCalled()
    expect(body.humanUserName).toBeNull()
    expect(body.items[0]).toMatchObject({ actorUserName: null, onBehalfOfUserName: null })
    expect(body.items[1]).toMatchObject({ actorUserName: null, onBehalfOfUserName: null })
  })

  it('returns null display names when server-side resolution finds no matching user', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: HUMAN, tenantId: TENANT_A, orgId: ORG_A })
    await setup([seedRow({ id: 'agent-1', actor_user_id: AGENT_USER, on_behalf_of_user_id: HUMAN })])

    const body = await (await GET(makeRequest(), { params })).json()

    expect(body.humanUserName).toBeNull()
    expect(body.items[0]).toMatchObject({
      actorUserName: null,
      onBehalfOfUserName: null,
    })
  })

  it('returns 401 when unauthenticated', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue(null)

    const res = await GET(makeRequest(), { params })
    expect(res.status).toBe(401)
  })

  it('returns 404 for an invalid (non-uuid) human user id', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: HUMAN, tenantId: TENANT_A, orgId: ORG_A })
    await setup([])

    const res = await GET(makeRequest(), { params: Promise.resolve({ humanUserId: 'not-a-uuid' }) })
    expect(res.status).toBe(404)
  })
})

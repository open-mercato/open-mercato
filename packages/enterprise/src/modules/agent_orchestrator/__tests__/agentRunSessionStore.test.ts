import type { AwilixContainer } from 'awilix'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AgentRunSession } from '../data/entities'
import {
  AGENT_RUN_SESSION_TTL_MS,
  DbAgentRunSessionStore,
  InMemoryAgentRunSessionStore,
} from '../lib/runtime/agentRunSessionStore'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

// The shared run-session store is the cross-process correlation seam (runner vs.
// the separate mcp:serve-http process). The DB impl mirrors these exact semantics.
describe('InMemoryAgentRunSessionStore', () => {
  const base = { tenantId: 't', organizationId: 'o' }

  it('resolves the active agent for an open run and null for an unknown token', async () => {
    const store = new InMemoryAgentRunSessionStore()
    await store.open({ sessionToken: 'sess_a', agentId: 'demo.agent', ...base })
    expect(await store.resolveActiveAgentId('sess_a')).toBe('demo.agent')
    expect(await store.resolveActiveAgentId('sess_unknown')).toBeNull()
  })

  it('completeOutcome is single-shot: completed → already_completed; missing → not_found', async () => {
    const store = new InMemoryAgentRunSessionStore()
    await store.open({ sessionToken: 'sess_b', agentId: 'demo.agent', ...base })
    expect(await store.completeOutcome('sess_b', { x: 1 })).toBe('completed')
    expect(await store.completeOutcome('sess_b', { x: 2 })).toBe('already_completed')
    expect(await store.completeOutcome('sess_missing', { x: 1 })).toBe('not_found')
  })

  it('readOutcome reports done only after completion, and never overwrites the captured outcome', async () => {
    const store = new InMemoryAgentRunSessionStore()
    await store.open({ sessionToken: 'sess_c', agentId: 'demo.agent', ...base })
    expect(await store.readOutcome('sess_c')).toEqual({ done: false })
    await store.completeOutcome('sess_c', { stage: 'won' })
    expect(await store.readOutcome('sess_c')).toEqual({ done: true, outcome: { stage: 'won' } })
    // already_completed second submit does not overwrite.
    await store.completeOutcome('sess_c', { stage: 'lost' })
    expect(await store.readOutcome('sess_c')).toEqual({ done: true, outcome: { stage: 'won' } })
  })

  it('dispose removes the run so resolve/read fail closed', async () => {
    const store = new InMemoryAgentRunSessionStore()
    await store.open({ sessionToken: 'sess_d', agentId: 'demo.agent', ...base })
    await store.dispose('sess_d')
    expect(await store.resolveActiveAgentId('sess_d')).toBeNull()
    expect(await store.readOutcome('sess_d')).toEqual({ done: false })
  })
})

describe('DbAgentRunSessionStore encrypted outcome reads', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('decrypts outcome via findOneWithDecryption and parses JSON-encoded encrypted jsonb strings', async () => {
    const forkedEm = { flush: jest.fn(async () => {}) }
    const container = {
      resolve: jest.fn(() => ({ fork: () => forkedEm })),
    } as unknown as AwilixContainer
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({
      sessionToken: 'sess_enc',
      status: 'completed',
      outcome: JSON.stringify({ kind: 'proposal', customer: 'Alice' }),
    })

    const now = new Date('2026-12-16T10:00:00.000Z')
    const store = new DbAgentRunSessionStore(container, { now: () => now })
    const result = await store.readOutcome('sess_enc')

    expect(findOneWithDecryption).toHaveBeenCalledWith(forkedEm, AgentRunSession, {
      sessionToken: 'sess_enc',
      $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
    })
    expect(result).toEqual({ done: true, outcome: { kind: 'proposal', customer: 'Alice' } })
  })

  it('returns done:false when session is pending or absent', async () => {
    const forkedEm = { flush: jest.fn(async () => {}) }
    const container = {
      resolve: jest.fn(() => ({ fork: () => forkedEm })),
    } as unknown as AwilixContainer
    ;(findOneWithDecryption as jest.Mock).mockResolvedValueOnce({
      sessionToken: 'sess_pending',
      status: 'pending',
      outcome: null,
    })

    const store = new DbAgentRunSessionStore(container)
    expect(await store.readOutcome('sess_pending')).toEqual({ done: false })
  })
})

describe('agent run session expiry', () => {
  const base = { tenantId: 't', organizationId: 'o' }
  const start = new Date('2026-12-16T10:00:00.000Z').getTime()

  it('stops resolving a session once its TTL has passed', async () => {
    let now = start
    const store = new InMemoryAgentRunSessionStore({ now: () => new Date(now) })
    await store.open({ sessionToken: 'sess_ttl', agentId: 'demo.agent', runId: 'run-1', ttlMs: 60_000, ...base })
    now = start + 59_999
    expect(await store.resolveActiveAgentId('sess_ttl')).toBe('demo.agent')
    now = start + 60_000
    expect(await store.resolveActiveAgentId('sess_ttl')).toBeNull()
    expect(await store.resolveActiveRunId('sess_ttl')).toBeNull()
    expect(await store.completeOutcome('sess_ttl', { x: 1 })).toBe('not_found')
    expect(await store.readOutcome('sess_ttl')).toEqual({ done: false })
  })

  it('defaults the TTL to the session token lifetime', async () => {
    let now = start
    const store = new InMemoryAgentRunSessionStore({ now: () => new Date(now) })
    await store.open({ sessionToken: 'sess_default', agentId: 'demo.agent', ...base })
    now = start + AGENT_RUN_SESSION_TTL_MS - 1
    expect(await store.resolveActiveAgentId('sess_default')).toBe('demo.agent')
    now = start + AGENT_RUN_SESSION_TTL_MS
    expect(await store.resolveActiveAgentId('sess_default')).toBeNull()
  })

  it('sweeps expired rows of the same scope on open and leaves other scopes alone', async () => {
    let now = start
    const store = new InMemoryAgentRunSessionStore({ now: () => new Date(now) })
    await store.open({ sessionToken: 'sess_old', agentId: 'demo.agent', ttlMs: 1_000, ...base })
    await store.open({ sessionToken: 'sess_other_org', agentId: 'demo.agent', ttlMs: 1_000, tenantId: 't', organizationId: 'o2' })
    now = start + 5_000
    await store.open({ sessionToken: 'sess_new', agentId: 'demo.agent', ...base })
    expect(store.size).toBe(2)
    expect(await store.resolveActiveAgentId('sess_new')).toBe('demo.agent')
  })

  it('DB store stamps expires_at on open, sweeps the scope, and filters lookups by expiry', async () => {
    const created: Array<Record<string, unknown>> = []
    const forkedEm = {
      nativeDelete: jest.fn(async () => 0),
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => {
        created.push(data)
        return data
      }),
      persist: jest.fn(),
      flush: jest.fn(async () => {}),
      findOne: jest.fn(async () => null),
    }
    const container = {
      resolve: jest.fn(() => ({ fork: () => forkedEm })),
    } as unknown as AwilixContainer
    const now = new Date(start)
    const store = new DbAgentRunSessionStore(container, { now: () => now })

    await store.open({ sessionToken: 'sess_db', agentId: 'demo.agent', ttlMs: 30_000, ...base })
    expect(forkedEm.nativeDelete).toHaveBeenCalledWith(AgentRunSession, {
      tenantId: 't',
      organizationId: 'o',
      expiresAt: { $lte: now },
    })
    expect(created[0].expiresAt).toEqual(new Date(start + 30_000))

    await store.resolveActiveAgentId('sess_db')
    expect(forkedEm.findOne).toHaveBeenCalledWith(
      AgentRunSession,
      { sessionToken: 'sess_db', $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] },
      { fields: ['id', 'agentId'] },
    )
  })
})

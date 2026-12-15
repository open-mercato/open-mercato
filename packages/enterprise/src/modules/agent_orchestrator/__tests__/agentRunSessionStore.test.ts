import type { AwilixContainer } from 'awilix'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AgentRunSession } from '../data/entities'
import { DbAgentRunSessionStore, InMemoryAgentRunSessionStore } from '../lib/runtime/agentRunSessionStore'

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

    const store = new DbAgentRunSessionStore(container)
    const result = await store.readOutcome('sess_enc')

    expect(findOneWithDecryption).toHaveBeenCalledWith(forkedEm, AgentRunSession, { sessionToken: 'sess_enc' })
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

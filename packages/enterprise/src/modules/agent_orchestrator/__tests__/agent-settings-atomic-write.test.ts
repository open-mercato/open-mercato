import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { writeAgentSettingAtomically } from '../lib/settings/agentSettings'

const scope = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }
const VERSION = new Date('2026-12-01T10:00:00.000Z')

type Row = { id: string; agentId: string; icon: string | null; tags: string[]; updatedAt: Date }

function fakeEm(existing: Row | null, options: { flushError?: unknown } = {}) {
  const events: string[] = []
  const em = {
    transactional: async <T,>(work: (tx: unknown) => Promise<T>): Promise<T> => {
      events.push('begin')
      const result = await work(em)
      events.push('commit')
      return result
    },
    findOne: async (_entity: unknown, _where: unknown, findOptions?: { lockMode?: unknown }) => {
      events.push(`lock:${String(findOptions?.lockMode)}`)
      return existing
    },
    create: (_entity: unknown, data: Record<string, unknown>) => ({ id: 'new', updatedAt: VERSION, ...data }),
    persist: () => {
      events.push('persist')
    },
    flush: async () => {
      if (options.flushError) throw options.flushError
      events.push('flush')
    },
  }
  return { em: em as unknown as EntityManager, events }
}

function row(): Row {
  return { id: '33333333-3333-4333-8333-333333333333', agentId: 'demo.agent', icon: 'bot', tags: ['a'], updatedAt: VERSION }
}

describe('writeAgentSettingAtomically', () => {
  it('checks the version on the row locked for update and writes in the same transaction', async () => {
    const existing = row()
    const { em, events } = fakeEm(existing)

    const saved = await writeAgentSettingAtomically(em, {
      scope,
      agentId: 'demo.agent',
      tags: ['b'],
      expectedUpdatedAt: VERSION.toISOString(),
    })

    expect(events).toEqual(['begin', `lock:${String(LockMode.PESSIMISTIC_WRITE)}`, 'flush', 'commit'])
    expect(existing.tags).toEqual(['b'])
    expect(existing.icon).toBe('bot')
    expect(saved.agentId).toBe('demo.agent')
  })

  it('rejects a stale concurrent update with 409 before writing', async () => {
    const existing = row()
    const { em, events } = fakeEm(existing)

    await expect(
      writeAgentSettingAtomically(em, { scope, agentId: 'demo.agent', tags: ['b'], expectedUpdatedAt: '2026-11-01T00:00:00.000Z' }),
    ).rejects.toMatchObject({ status: 409 })
    expect(events).not.toContain('flush')
    expect(existing.tags).toEqual(['a'])
  })

  it('creates the row on a first save', async () => {
    const { em, events } = fakeEm(null)

    const saved = await writeAgentSettingAtomically(em, { scope, agentId: 'demo.agent', icon: 'bot' })

    expect(events).toContain('persist')
    expect(saved.icon).toBe('bot')
    expect(saved.tags).toEqual([])
  })

  it('maps a lost first-save insert race to 409', async () => {
    const uniqueViolation = Object.assign(new Error('duplicate key value violates unique constraint "agent_settings_org_agent_uq"'), {
      code: '23505',
      constraint: 'agent_settings_org_agent_uq',
    })
    const { em } = fakeEm(null, { flushError: uniqueViolation })

    await expect(writeAgentSettingAtomically(em, { scope, agentId: 'demo.agent', icon: 'bot' })).rejects.toMatchObject({ status: 409 })
  })
})

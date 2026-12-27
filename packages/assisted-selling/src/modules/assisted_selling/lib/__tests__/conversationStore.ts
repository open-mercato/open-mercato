import type { EntityManager } from '@mikro-orm/postgresql'
import {
  AssistedSellingMessage,
  AssistedSellingParticipant,
  AssistedSellingProposal,
  AssistedSellingThread,
} from '../../data/entities'

export type Row = Record<string, unknown>
type Where = Record<string, unknown>

export const TENANT_A = '11111111-1111-4111-8111-111111111111'
export const TENANT_B = '99999999-9999-4999-8999-999999999999'
export const ORG_A = '22222222-2222-4222-8222-222222222222'
export const ORG_B = '33333333-3333-4333-8333-333333333333'
export const STORE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function comparable(value: unknown): unknown {
  return value instanceof Date ? value.getTime() : value
}

function matchesCondition(value: unknown, condition: unknown): boolean {
  if (condition && typeof condition === 'object' && !(condition instanceof Date) && !Array.isArray(condition)) {
    return Object.entries(condition as Where).every(([operator, operand]) => {
      const left = comparable(value)
      const right = comparable(operand)
      switch (operator) {
        case '$in': return (operand as unknown[]).includes(value)
        case '$nin': return !(operand as unknown[]).includes(value)
        case '$ne': return (value ?? null) !== (operand ?? null)
        case '$lte': return value !== null && value !== undefined && (left as number) <= (right as number)
        case '$lt': return value !== null && value !== undefined && (left as number) < (right as number)
        case '$gte': return value !== null && value !== undefined && (left as number) >= (right as number)
        default: throw new Error(`[internal] unsupported operator ${operator}`)
      }
    })
  }
  return comparable(value ?? null) === comparable(condition ?? null)
}

export function matches(row: Row, where: Where): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === '$or') return (condition as Where[]).some((part) => matches(row, part))
    if (key === '$and') return (condition as Where[]).every((part) => matches(row, part))
    return matchesCondition(row[key], condition)
  })
}

export function thread(id: string, extra: Row = {}): Row {
  const at = new Date('2026-12-01T10:00:00.000Z')
  return {
    id,
    tenantId: TENANT_A,
    organizationId: ORG_A,
    storeId: STORE,
    buyerCartId: `${id.slice(0, 35)}c`,
    customerId: null,
    customerUserId: null,
    status: 'open',
    modeSnapshot: 'rep',
    assignedActorId: null,
    liveProposalCount: 0,
    lastActivityAt: at,
    closedAt: null,
    createdAt: at,
    updatedAt: at,
    deletedAt: null,
    ...extra,
  }
}

export function participant(id: string, threadId: string, extra: Row = {}): Row {
  const at = new Date('2026-12-01T10:00:00.000Z')
  return { id, threadId, tenantId: TENANT_A, organizationId: ORG_A, actorType: 'buyer', actorId: null, displayName: null, joinedAt: at, createdAt: at, updatedAt: at, deletedAt: null, ...extra }
}

export function message(id: string, threadId: string, extra: Row = {}): Row {
  const at = new Date('2026-12-01T10:00:00.000Z')
  return { id, threadId, tenantId: TENANT_A, organizationId: ORG_A, participantId: null, body: 'text', bodyFormat: 'text', sentAt: at, createdAt: at, updatedAt: at, deletedAt: null, ...extra }
}

export function proposal(id: string, threadId: string, extra: Row = {}): Row {
  const at = new Date('2026-12-01T10:00:00.000Z')
  return {
    id,
    threadId,
    tenantId: TENANT_A,
    organizationId: ORG_A,
    proposalCartId: `${id.slice(0, 35)}d`,
    targetCartId: `${threadId.slice(0, 35)}c`,
    authoredByActorType: 'rep',
    authoredByActorId: '66666666-6666-4666-8666-666666666666',
    approvedByActorId: null,
    status: 'rejected',
    rejectionReason: 'too expensive',
    publishedAt: at,
    expiresAt: at,
    createdAt: at,
    updatedAt: at,
    deletedAt: null,
    ...extra,
  }
}

export type ConversationSeed = {
  threads?: Row[]
  participants?: Row[]
  messages?: Row[]
  proposals?: Row[]
}

export function createConversationStore(seed: ConversationSeed = {}) {
  const tables = new Map<unknown, Row[]>([
    [AssistedSellingThread, (seed.threads ?? []).map((row) => ({ ...row }))],
    [AssistedSellingParticipant, (seed.participants ?? []).map((row) => ({ ...row }))],
    [AssistedSellingMessage, (seed.messages ?? []).map((row) => ({ ...row }))],
    [AssistedSellingProposal, (seed.proposals ?? []).map((row) => ({ ...row }))],
  ])
  const table = (entity: unknown): Row[] => {
    const rows = tables.get(entity)
    if (!rows) throw new Error(`[internal] unexpected entity ${String(entity)}`)
    return rows
  }
  const failures: Array<{ entity: unknown; when: (where: Where) => boolean; error: Error }> = []

  const em = {
    find: jest.fn(async (entity: unknown, where: Where, options?: { limit?: number }) => {
      const rows = table(entity).filter((row) => matches(row, where)).map((row) => ({ ...row }))
      return options?.limit ? rows.slice(0, options.limit) : rows
    }),
    findOne: jest.fn(async (entity: unknown, where: Where) => {
      const row = table(entity).find((candidate) => matches(candidate, where))
      return row ? { ...row } : null
    }),
    count: jest.fn(async (entity: unknown, where: Where) => table(entity).filter((row) => matches(row, where)).length),
    nativeUpdate: jest.fn(async (entity: unknown, where: Where, data: Row) => {
      const failure = failures.find((entry) => entry.entity === entity && entry.when(where))
      if (failure) throw failure.error
      let affected = 0
      for (const row of table(entity)) {
        if (!matches(row, where)) continue
        Object.assign(row, data)
        affected += 1
      }
      return affected
    }),
    nativeDelete: jest.fn(async (entity: unknown, where: Where) => {
      const rows = table(entity)
      const kept = rows.filter((row) => !matches(row, where))
      const affected = rows.length - kept.length
      rows.splice(0, rows.length, ...kept)
      return affected
    }),
    transactional: jest.fn(async <T>(callback: (tx: unknown) => Promise<T>): Promise<T> => {
      const snapshot = new Map([...tables.entries()].map(([entity, rows]) => [entity, rows.map((row) => ({ ...row }))]))
      try {
        return await callback(em)
      } catch (error) {
        for (const [entity, rows] of snapshot) table(entity).splice(0, table(entity).length, ...rows)
        throw error
      }
    }),
    fork: jest.fn(() => em),
    flush: jest.fn(async () => undefined),
  }

  return {
    em: em as typeof em & EntityManager,
    rows: (entity: unknown) => table(entity),
    failOn: (entity: unknown, when: (where: Where) => boolean, error: Error) => failures.push({ entity, when, error }),
  }
}

export async function findWithDecryptionThroughStore(
  em: { find: (entity: unknown, where: Where, options?: unknown) => Promise<Row[]> },
  entity: unknown,
  where: Where,
  options?: unknown,
) {
  return em.find(entity, where, options)
}

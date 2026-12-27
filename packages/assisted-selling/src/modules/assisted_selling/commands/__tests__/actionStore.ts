import { LockMode } from '@mikro-orm/core'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import {
  AssistedSellingMessage,
  AssistedSellingParticipant,
  AssistedSellingProposal,
  AssistedSellingThread,
} from '../../data/entities'
import { ORG_A, TENANT_A, matches, type Row } from '../../lib/__tests__/conversationStore'

type Where = Record<string, unknown>
type FindOptions = { lockMode?: LockMode; refresh?: boolean; orderBy?: Record<string, 'ASC' | 'DESC'> }

export const REP_ID = '55555555-5555-4555-8555-555555555555'
export const OTHER_REP_ID = '77777777-7777-4777-8777-777777777777'
export const THREAD_ID = '44444444-4444-4444-8444-444444444444'

const ENTITIES = [AssistedSellingThread, AssistedSellingParticipant, AssistedSellingMessage, AssistedSellingProposal, User]

export type ActionStoreSeed = {
  threads?: Row[]
  participants?: Row[]
  messages?: Row[]
  users?: Row[]
}

/**
 * An in-memory EntityManager with identity semantics: reads return the stored rows, new rows land
 * on flush, and a rollback restores every row to its state at `begin`. Each `findOne` call records
 * its options so tests can assert the row lock.
 */
export function createActionStore(seed: ActionStoreSeed = {}) {
  const tables = new Map<unknown, Row[]>([
    [AssistedSellingThread, (seed.threads ?? []).map((row) => ({ ...row }))],
    [AssistedSellingParticipant, (seed.participants ?? []).map((row) => ({ ...row }))],
    [AssistedSellingMessage, (seed.messages ?? []).map((row) => ({ ...row }))],
    [AssistedSellingProposal, []],
    [User, (seed.users ?? []).map((row) => ({ ...row }))],
  ])
  const table = (entity: unknown): Row[] => {
    const rows = tables.get(entity)
    if (!rows) throw new Error(`[internal] unexpected entity ${String(entity)}`)
    return rows
  }
  const entityOf = new WeakMap<Row, unknown>()
  const pending: Row[] = []
  const flushErrors: unknown[] = []
  const beforeLock: Array<() => void> = []
  const afterRollback: Array<() => void> = []
  let snapshot: Map<Row, Row> | null = null
  let snapshotLengths: Map<unknown, number> | null = null
  let inTransaction = false

  const em = {
    findOne: jest.fn(async (entity: unknown, where: Where, options?: FindOptions) => {
      if (options?.lockMode === LockMode.PESSIMISTIC_WRITE) {
        for (const hook of beforeLock.splice(0)) hook()
      }
      return table(entity).find((row) => matches(row, where)) ?? null
    }),
    find: jest.fn(async (entity: unknown, where: Where) => table(entity).filter((row) => matches(row, where))),
    create: jest.fn((entity: unknown, data: Row) => {
      const row = { ...data }
      entityOf.set(row, entity)
      return row
    }),
    persist: jest.fn((row: Row) => {
      const entity = entityOf.get(row)
      if (entity && !table(entity).includes(row) && !pending.includes(row)) pending.push(row)
    }),
    flush: jest.fn(async () => {
      const error = flushErrors.shift()
      if (error) throw error
      for (const row of pending.splice(0)) table(entityOf.get(row)).push(row)
    }),
    begin: jest.fn(async () => {
      inTransaction = true
      snapshot = new Map()
      snapshotLengths = new Map()
      for (const entity of ENTITIES) {
        snapshotLengths.set(entity, table(entity).length)
        for (const row of table(entity)) snapshot.set(row, { ...row })
      }
    }),
    commit: jest.fn(async () => {
      inTransaction = false
      snapshot = null
    }),
    rollback: jest.fn(async () => {
      inTransaction = false
      pending.splice(0)
      if (snapshot && snapshotLengths) {
        for (const entity of ENTITIES) table(entity).splice(snapshotLengths.get(entity) ?? 0)
        for (const [row, copy] of snapshot) {
          for (const key of Object.keys(row)) delete row[key]
          Object.assign(row, copy)
        }
      }
      snapshot = null
      for (const hook of afterRollback.splice(0)) hook()
    }),
    isInTransaction: jest.fn(() => inTransaction),
    fork: jest.fn(),
  }
  em.fork.mockImplementation(() => em)

  return {
    em,
    rows: (entity: unknown) => table(entity),
    failNextFlush: (error: unknown) => flushErrors.push(error),
    beforeNextLock: (hook: () => void) => beforeLock.push(hook),
    afterNextRollback: (hook: () => void) => afterRollback.push(hook),
    lockCalls: () =>
      em.findOne.mock.calls.filter((call) => (call[2] as FindOptions | undefined)?.lockMode === LockMode.PESSIMISTIC_WRITE),
  }
}

export function makeRbac(grantedFeatures: string[]) {
  return {
    userHasAllFeatures: jest.fn(async (_userId: string, required: string[], _scope: unknown) =>
      required.every((feature) =>
        grantedFeatures.some((granted) => granted === '*' || granted === feature || (granted.endsWith('.*') && feature.startsWith(granted.slice(0, -1)))),
      ),
    ),
  }
}

export function makeActionCtx(options: {
  em: unknown
  rbac?: ReturnType<typeof makeRbac> | null
  userId?: string
  tenantId?: string
  request?: Request
  services?: Record<string, unknown>
}): CommandRuntimeContext {
  const services: Record<string, unknown> = {
    em: options.em,
    rbacService: options.rbac === undefined ? makeRbac(['assisted_selling.*', 'cart.*']) : options.rbac,
    ...options.services,
  }
  return {
    container: {
      resolve: (name: string) => {
        if (!(name in services)) {
          throw Object.assign(new Error(`Could not resolve '${name}'.`), { name: 'AwilixResolutionError' })
        }
        return services[name]
      },
    },
    auth: { sub: options.userId ?? REP_ID, tenantId: options.tenantId ?? TENANT_A, orgId: ORG_A },
    selectedOrganizationId: ORG_A,
    organizationIds: [ORG_A],
    organizationScope: null,
    request: options.request,
  } as unknown as CommandRuntimeContext
}

export const API_KEY_ID = '88888888-8888-4888-8888-888888888888'

/** An API-key principal (D-AS3-2): `sub` is `api_key:<id>`, `userId` the user the key acts for. */
export function withApiKeyAuth(ctx: CommandRuntimeContext, userId: string | null): CommandRuntimeContext {
  return {
    ...ctx,
    auth: {
      sub: `api_key:${API_KEY_ID}`,
      tenantId: TENANT_A,
      orgId: ORG_A,
      isApiKey: true,
      keyId: API_KEY_ID,
      ...(userId ? { userId } : {}),
    },
  } as CommandRuntimeContext
}

export function participantUniqueViolation(): Error {
  return Object.assign(
    new Error('duplicate key value violates unique constraint "assisted_selling_participants_thread_actor_unique_idx"'),
    { code: '23505', constraint: 'assisted_selling_participants_thread_actor_unique_idx' },
  )
}

export function settings(mode: 'rep' | 'off') {
  return { mode, proposalTtlSeconds: 259200, maxProposalLines: 50, conversationRetentionDays: 365, idleCloseDays: 30 }
}

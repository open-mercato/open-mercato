import { User } from '@open-mercato/core/modules/auth/data/entities'
import type { MutationGuard } from '@open-mercato/shared/lib/crud/mutation-guard-registry'
import {
  AssistedSellingMessage,
  AssistedSellingParticipant,
  AssistedSellingProposal,
  AssistedSellingThread,
} from '../../../data/entities'
import { matches, type Row } from '../../../lib/__tests__/conversationStore'

export const TENANT_A = '11111111-1111-4111-8111-111111111111'
export const TENANT_B = '99999999-9999-4999-8999-999999999999'
export const ORG_A = '22222222-2222-4222-8222-222222222222'
export const ORG_B = '33333333-3333-4333-8333-333333333333'
export const STORE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
export const STORE_A2 = 'abababab-abab-4bab-8bab-abababababab'
export const STORE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
export const GUEST_CART_ID = 'c0000000-0000-4000-8000-000000000001'
export const IDENTIFIED_CART_ID = 'c0000000-0000-4000-8000-000000000002'
export const TENANT_B_CART_ID = 'c0000000-0000-4000-8000-000000000003'
export const CUSTOMER_USER_ID = 'd0000000-0000-4000-8000-000000000001'
export const OTHER_CUSTOMER_USER_ID = 'd0000000-0000-4000-8000-000000000002'
export const CUSTOMER_ID = 'e0000000-0000-4000-8000-000000000001'
export const THREAD_ID = 'f0000000-0000-4000-8000-000000000001'
export const REP_ID = '55555555-5555-4555-8555-555555555555'
export const FORMER_REP_ID = '77777777-7777-4777-8777-777777777777'

export const HOST_A = 'shop-a.example'
export const HOST_A2 = 'shop-a2.example'
export const HOST_B = 'shop-b.example'

export const GUEST_TOKEN = 'guest-token-a'
export const IDENTIFIED_TOKEN = 'identified-token-a'
export const PROPOSAL_TOKEN = 'proposal-cart-token-a'
export const TENANT_B_TOKEN = 'guest-token-b'

export const AT = new Date('2026-12-01T10:00:00.000Z')

const HOSTS: Record<string, { tenantId: string; organizationId: string; store: { id: string } }> = {
  [HOST_A]: { tenantId: TENANT_A, organizationId: ORG_A, store: { id: STORE_A } },
  [HOST_A2]: { tenantId: TENANT_A, organizationId: ORG_A, store: { id: STORE_A2 } },
  [HOST_B]: { tenantId: TENANT_B, organizationId: ORG_B, store: { id: STORE_B } },
}

const BASKETS: Record<string, Row> = {
  [GUEST_TOKEN]: {
    id: GUEST_CART_ID, tenantId: TENANT_A, organizationId: ORG_A, storeId: STORE_A, status: 'active', customerId: null, customerUserId: null,
  },
  [IDENTIFIED_TOKEN]: {
    id: IDENTIFIED_CART_ID, tenantId: TENANT_A, organizationId: ORG_A, storeId: STORE_A, status: 'active', customerId: CUSTOMER_ID, customerUserId: CUSTOMER_USER_ID,
  },
  [TENANT_B_TOKEN]: {
    id: TENANT_B_CART_ID, tenantId: TENANT_B, organizationId: ORG_B, storeId: STORE_B, status: 'active', customerId: null, customerUserId: null,
  },
}

type ConsumeResult = { allowed: boolean; degraded?: boolean; remainingPoints: number; msBeforeNext: number }

export type HarnessState = {
  services: Record<string, unknown>
  tables: Map<unknown, Row[]>
  guards: MutationGuard[]
  findCalls: Array<{ entity: unknown; where: Row; options?: Row }>
}

export const state: HarnessState = {
  services: {},
  tables: new Map(),
  guards: [],
  findCalls: [],
}

function storefrontResolutionError(): Error {
  return Object.assign(new Error('[internal] storefront store resolution failed: store_not_found'), {
    [Symbol.for('@open-mercato/ecommerce/StorefrontResolutionError')]: true,
  })
}

export const mockConsume = jest.fn(async (_key: string, _config: unknown): Promise<ConsumeResult> => ({ allowed: true, remainingPoints: 100, msBeforeNext: 0 }))
export const mockCommandExecute = jest.fn(async (..._args: unknown[]): Promise<{ result: unknown }> => ({ result: null }))
export const mockResolveBasketByToken = jest.fn(async (input: { token: string; tenantId: string; organizationId: string; storeId: string | null }) => {
  const basket = BASKETS[input.token]
  if (!basket) return null
  if (basket.tenantId !== input.tenantId || basket.organizationId !== input.organizationId || basket.storeId !== input.storeId) return null
  return { ...basket }
})
export const mockStoreResolve = jest.fn(async (request: Request) => {
  const host = request.headers.get('host') ?? new URL(request.url).host
  const context = HOSTS[host]
  if (!context) throw storefrontResolutionError()
  return context
})

export function resetHarness(): void {
  mockConsume.mockReset()
  mockConsume.mockResolvedValue({ allowed: true, remainingPoints: 100, msBeforeNext: 0 })
  mockCommandExecute.mockReset()
  mockResolveBasketByToken.mockClear()
  mockStoreResolve.mockClear()
  state.guards = []
  state.findCalls = []
  state.tables = new Map<unknown, Row[]>([
    [AssistedSellingThread, []],
    [AssistedSellingParticipant, []],
    [AssistedSellingMessage, []],
    [AssistedSellingProposal, []],
    [User, []],
  ])
  const em: Row = {}
  em.fork = () => em
  state.services = {
    em,
    commandBus: { execute: mockCommandExecute },
    cartService: { resolveBasketByToken: mockResolveBasketByToken },
    storeContextService: { resolve: mockStoreResolve },
    rateLimiterService: { trustProxyDepth: 1, consume: mockConsume },
  }
}

export function rows(entity: unknown): Row[] {
  const table = state.tables.get(entity)
  if (!table) throw new Error(`[internal] unexpected entity ${String(entity)}`)
  return table
}

function compare(left: unknown, right: unknown): number {
  const a = left instanceof Date ? left.getTime() : left
  const b = right instanceof Date ? right.getTime() : right
  if (a === b) return 0
  return (a as number | string) < (b as number | string) ? -1 : 1
}

function isGreaterThan(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (!condition || typeof condition !== 'object' || condition instanceof Date || !('$gt' in condition)) return true
    const value = row[key]
    const operand = (condition as { $gt: unknown }).$gt
    if (value === null || value === undefined) return false
    return compare(value, operand) > 0
  })
}

function withoutGreaterThan(where: Row): Row {
  return Object.fromEntries(
    Object.entries(where).filter(([, condition]) => !(condition && typeof condition === 'object' && !(condition instanceof Date) && '$gt' in condition)),
  )
}

export function findRows(entity: unknown, where: Row, options?: Row): Row[] {
  state.findCalls.push({ entity, where, options })
  let found = rows(entity).filter((row) => matches(row, withoutGreaterThan(where)) && isGreaterThan(row, where))
  const orderBy = options?.orderBy as Record<string, 'ASC' | 'DESC'> | undefined
  if (orderBy) {
    const keys = Object.entries(orderBy)
    found = [...found].sort((left, right) => {
      for (const [key, direction] of keys) {
        const result = compare(left[key], right[key])
        if (result !== 0) return direction === 'DESC' ? -result : result
      }
      return 0
    })
  }
  if (typeof options?.limit === 'number') found = found.slice(0, options.limit)
  return found
}

export const encryptionFindModule = {
  findWithDecryption: jest.fn(async (_em: unknown, entity: unknown, where: Row, options?: Row) => findRows(entity, where, options)),
  findOneWithDecryption: jest.fn(async (_em: unknown, entity: unknown, where: Row, options?: Row) => findRows(entity, where, options)[0] ?? null),
}

function unregistered(name: string): Error {
  return Object.assign(new Error(`Could not resolve '${name}'.`), { name: 'AwilixResolutionError' })
}

export const container = {
  resolve: (name: string) => {
    if (!(name in state.services)) throw unregistered(name)
    return state.services[name]
  },
  hasRegistration: (name: string) => name in state.services,
}

export const containerModule = {
  createRequestContainer: jest.fn(async () => container),
}

/** The session subject is the Bearer value or the `customer_auth_token` cookie value. */
export const customerAuthModule = {
  getCustomerAuthFromRequest: jest.fn(async (request: Request) => {
    const bearer = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim()
    if (bearer) return { sub: bearer }
    const cookie = request.headers.get('cookie') ?? ''
    const match = /(?:^|;\s*)customer_auth_token=([^;]+)/.exec(cookie)
    return match ? { sub: match[1] } : null
  }),
}

export const translationsModule = {
  resolveTranslations: jest.fn(async () => ({ translate: (key: string, fallback?: string) => fallback ?? key })),
}

export const guardStoreModule = {
  getAllMutationGuardInstances: jest.fn(() => state.guards),
}

export function buyerRequest(
  path: string,
  options: { method?: string; host?: string; token?: string | null; headers?: Record<string, string>; body?: unknown } = {},
): Request {
  const headers: Record<string, string> = { host: options.host ?? HOST_A, 'x-forwarded-for': '203.0.113.7', ...options.headers }
  const token = options.token === undefined ? GUEST_TOKEN : options.token
  if (token) headers['X-Cart-Token'] = token
  const init: RequestInit = { method: options.method ?? 'GET', headers }
  if (options.body !== undefined) {
    init.body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
    headers['content-type'] = 'application/json'
  }
  return new Request(`https://${options.host ?? HOST_A}/api/assisted_selling/storefront${path}`, init)
}

export function seedThread(extra: Row = {}): Row {
  const row: Row = {
    id: THREAD_ID,
    tenantId: TENANT_A,
    organizationId: ORG_A,
    storeId: STORE_A,
    buyerCartId: GUEST_CART_ID,
    customerId: null,
    customerUserId: null,
    status: 'open',
    modeSnapshot: 'rep',
    assignedActorId: null,
    liveProposalCount: 0,
    lastActivityAt: AT,
    closedAt: null,
    createdAt: AT,
    updatedAt: new Date('2026-12-01T10:05:00.000Z'),
    deletedAt: null,
    ...extra,
  }
  rows(AssistedSellingThread).push(row)
  return row
}

export function seedParticipant(id: string, extra: Row = {}): Row {
  const row: Row = {
    id, tenantId: TENANT_A, organizationId: ORG_A, threadId: THREAD_ID, actorType: 'buyer', actorId: null, displayName: null,
    joinedAt: AT, leftAt: null, createdAt: AT, updatedAt: AT, deletedAt: null, ...extra,
  }
  rows(AssistedSellingParticipant).push(row)
  return row
}

export function seedMessage(id: string, extra: Row = {}): Row {
  const row: Row = {
    id, tenantId: TENANT_A, organizationId: ORG_A, threadId: THREAD_ID, participantId: null, body: 'Hello', bodyFormat: 'text',
    proposalId: null, sentAt: AT, createdAt: AT, updatedAt: AT, deletedAt: null, ...extra,
  }
  rows(AssistedSellingMessage).push(row)
  return row
}

export function seedProposal(id: string, extra: Row = {}): Row {
  const row: Row = {
    id, tenantId: TENANT_A, organizationId: ORG_A, threadId: THREAD_ID, status: 'published', publishedAt: AT, createdAt: AT,
    updatedAt: AT, deletedAt: null, ...extra,
  }
  rows(AssistedSellingProposal).push(row)
  return row
}

export function seedUser(id: string, extra: Row = {}): Row {
  const row: Row = { id, tenantId: TENANT_A, name: null, deletedAt: null, ...extra }
  rows(User).push(row)
  return row
}

export function readCalls(entity: unknown) {
  return state.findCalls.filter((call) => call.entity === entity)
}

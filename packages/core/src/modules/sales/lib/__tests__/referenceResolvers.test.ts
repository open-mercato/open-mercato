/** @jest-environment node */

import { asValue, createContainer, InjectionMode } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { agentReferenceResolverDiKey, type AgentReferenceResolver } from '@open-mercato/shared/lib/ai/referenceResolver'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { SalesOrder, SalesQuote } from '../../data/entities'
import { register } from '../../di'
import {
  SALES_ORDER_REFERENCE_RESOLVER_ID,
  SALES_QUOTE_REFERENCE_RESOLVER_ID,
} from '../referenceResolvers'

type Row = Record<string, unknown>
type FindOptions = { fields?: string[] }

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(
    async (
      em: { __find: (entity: unknown, where: Row, options?: FindOptions) => Row[] },
      entity: unknown,
      where: Row,
      options?: FindOptions,
    ) => em.__find(entity, where, options),
  ),
}))

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '44444444-4444-4444-8444-444444444444'
const ORDER_A = 'aaaa1111-0000-4000-8000-0000000000a1'
const ORDER_DELETED = 'aaaa1111-0000-4000-8000-0000000000a2'
const ORDER_ORG_B = 'aaaa1111-0000-4000-8000-0000000000a3'
const QUOTE_A = 'bbbb1111-0000-4000-8000-0000000000b1'
const QUOTE_DELETED = 'bbbb1111-0000-4000-8000-0000000000b2'
const USER_ORDERS = 'dddd1111-0000-4000-8000-0000000000d1'
const USER_QUOTES = 'dddd1111-0000-4000-8000-0000000000d2'
const TS_1 = new Date('2026-12-03T10:00:00.000Z')
const TS_2 = new Date('2026-12-04T15:30:00.000Z')

function matchesValue(actual: unknown, expected: unknown): boolean {
  if (typeof expected === 'object' && expected !== null && '$in' in expected) {
    return (expected as { $in: unknown[] }).$in.includes(actual)
  }
  return (actual ?? null) === (expected ?? null)
}

function matchesWhere(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => matchesValue(row[key], value))
}

function createFixture() {
  const tables = new Map<unknown, Row[]>([
    [
      SalesOrder,
      [
        { id: ORDER_A, tenantId: TENANT_A, organizationId: ORG_A, deletedAt: null, updatedAt: TS_1 },
        { id: ORDER_DELETED, tenantId: TENANT_A, organizationId: ORG_A, deletedAt: TS_1, updatedAt: TS_1 },
        { id: ORDER_ORG_B, tenantId: TENANT_A, organizationId: ORG_B, deletedAt: null, updatedAt: TS_1 },
      ],
    ],
    [
      SalesQuote,
      [
        { id: QUOTE_A, tenantId: TENANT_A, organizationId: ORG_A, deletedAt: null, updatedAt: TS_2 },
        { id: QUOTE_DELETED, tenantId: TENANT_A, organizationId: ORG_A, deletedAt: TS_2, updatedAt: TS_2 },
      ],
    ],
  ])
  const queries: Array<{ entity: unknown; where: Row }> = []
  const em = {
    __find: (entity: unknown, where: Row, options?: FindOptions) => {
      queries.push({ entity, where })
      const matched = (tables.get(entity) ?? []).filter((row) => matchesWhere(row, where))
      const fields = options?.fields
      return fields ? matched.map((row) => Object.fromEntries(fields.map((field) => [field, row[field]]))) : matched
    },
  } as unknown as EntityManager

  const grants = new Map<string, string[]>([
    [USER_ORDERS, ['sales.orders.view']],
    [USER_QUOTES, ['sales.quotes.view']],
    ['api_key:key-quotes', ['sales.quotes.view']],
  ])
  const rbacService = {
    userHasAllFeatures: jest.fn(async (subject: string, required: string[], scope: { organizationId: string | null }) => {
      if (scope.organizationId !== ORG_A) return false
      const held = grants.get(subject) ?? []
      return required.every((feature) => held.includes(feature))
    }),
  }

  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({ em: asValue(em), rbacService: asValue(rbacService) })
  register(container as unknown as AppContainer)
  return { scope: container.createScope(), queries }
}

describe('sales built-in reference resolvers', () => {
  it('resolves sales.order in one batched query with tenant/org, soft-delete, version, and RBAC checks', async () => {
    const { scope, queries } = createFixture()
    const resolver = scope.resolve<AgentReferenceResolver>(agentReferenceResolverDiKey(SALES_ORDER_REFERENCE_RESOLVER_ID))
    expect(resolver.id).toBe('sales.order')
    expect(resolver.contractVersion).toBe(1)

    const result = await resolver.resolve(
      [
        { id: ORDER_A, version: TS_1.toISOString() },
        { id: ORDER_DELETED },
        { id: ORDER_ORG_B },
        { id: 'not-a-uuid' },
      ],
      { tenantId: TENANT_A, organizationId: ORG_A, principal: { userId: USER_ORDERS } },
    )
    expect(queries).toHaveLength(1)
    expect(result.get(ORDER_A)).toEqual({ status: 'exists', version: TS_1.toISOString() })
    expect(result.get(ORDER_DELETED)).toEqual({ status: 'not_found' })
    expect(result.get(ORDER_ORG_B)).toEqual({ status: 'not_found' })
    expect(result.get('not-a-uuid')).toEqual({ status: 'not_found' })

    queries.length = 0
    const denied = await resolver.resolve(
      [{ id: ORDER_A, version: TS_1.toISOString() }],
      { tenantId: TENANT_A, organizationId: ORG_A, principal: { userId: USER_QUOTES } },
    )
    expect(denied.get(ORDER_A)).toEqual({ status: 'not_found' })
    expect(queries).toHaveLength(0)
  })

  it('resolves sales.quote for user and API key principals and fails closed without principal', async () => {
    const { scope, queries } = createFixture()
    const resolver = scope.resolve<AgentReferenceResolver>(agentReferenceResolverDiKey(SALES_QUOTE_REFERENCE_RESOLVER_ID))
    expect(resolver.id).toBe('sales.quote')

    const mismatch = await resolver.resolve(
      [{ id: QUOTE_A, version: TS_1.toISOString() }, { id: QUOTE_DELETED }],
      { tenantId: TENANT_A, organizationId: ORG_A, principal: { userId: USER_QUOTES } },
    )
    expect(queries).toHaveLength(1)
    expect(mismatch.get(QUOTE_A)).toEqual({ status: 'version_mismatch', currentVersion: TS_2.toISOString() })
    expect(mismatch.get(QUOTE_DELETED)).toEqual({ status: 'not_found' })

    const byKey = await resolver.resolve(
      [{ id: QUOTE_A }],
      { tenantId: TENANT_A, organizationId: ORG_A, principal: { userId: USER_ORDERS, apiKeyId: 'key-quotes' } },
    )
    expect(byKey.get(QUOTE_A)).toEqual({ status: 'exists', version: TS_2.toISOString() })

    queries.length = 0
    const noPrincipal = await resolver.resolve([{ id: QUOTE_A }], { tenantId: TENANT_A, organizationId: ORG_A })
    expect(noPrincipal.get(QUOTE_A)).toEqual({ status: 'not_found' })
    expect(queries).toHaveLength(0)
  })
})

/** @jest-environment node */

import { asValue, createContainer, InjectionMode } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { agentReferenceResolverDiKey, type AgentReferenceResolver } from '@open-mercato/shared/lib/ai/referenceResolver'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { CustomerDeal, CustomerEntity } from '../../data/entities'
import { register } from '../../di'
import {
  CUSTOMER_COMPANY_REFERENCE_RESOLVER_ID,
  CUSTOMER_DEAL_REFERENCE_RESOLVER_ID,
  CUSTOMER_PERSON_REFERENCE_RESOLVER_ID,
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
const COMPANY_A = 'aaaa0000-0000-4000-8000-0000000000a1'
const COMPANY_DELETED = 'aaaa0000-0000-4000-8000-0000000000a2'
const COMPANY_ORG_B = 'aaaa0000-0000-4000-8000-0000000000a3'
const PERSON_A = 'bbbb0000-0000-4000-8000-0000000000b1'
const DEAL_A = 'cccc0000-0000-4000-8000-0000000000c1'
const DEAL_DELETED = 'cccc0000-0000-4000-8000-0000000000c2'
const USER_COMPANIES = 'dddd0000-0000-4000-8000-0000000000d1'
const USER_PEOPLE = 'dddd0000-0000-4000-8000-0000000000d2'
const USER_DEALS = 'dddd0000-0000-4000-8000-0000000000d3'
const USER_NONE = 'dddd0000-0000-4000-8000-0000000000d4'
const TS_1 = new Date('2026-12-01T09:00:00.000Z')
const TS_2 = new Date('2026-12-02T11:15:00.000Z')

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
      CustomerEntity,
      [
        { id: COMPANY_A, kind: 'company', tenantId: TENANT_A, organizationId: ORG_A, deletedAt: null, updatedAt: TS_1 },
        { id: COMPANY_DELETED, kind: 'company', tenantId: TENANT_A, organizationId: ORG_A, deletedAt: TS_1, updatedAt: TS_1 },
        { id: COMPANY_ORG_B, kind: 'company', tenantId: TENANT_A, organizationId: ORG_B, deletedAt: null, updatedAt: TS_1 },
        { id: PERSON_A, kind: 'person', tenantId: TENANT_A, organizationId: ORG_A, deletedAt: null, updatedAt: TS_2 },
      ],
    ],
    [
      CustomerDeal,
      [
        { id: DEAL_A, tenantId: TENANT_A, organizationId: ORG_A, deletedAt: null, updatedAt: TS_1 },
        { id: DEAL_DELETED, tenantId: TENANT_A, organizationId: ORG_A, deletedAt: TS_2, updatedAt: TS_2 },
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
    [USER_COMPANIES, ['customers.companies.view']],
    [USER_PEOPLE, ['customers.people.view']],
    [USER_DEALS, ['customers.deals.view']],
    ['api_key:key-deals', ['customers.deals.view']],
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
  const scope = container.createScope()
  return { scope, queries, rbacService }
}

describe('customers built-in reference resolvers', () => {
  it('resolves customers.company in one batched query and distinguishes kind=company from kind=person', async () => {
    const { scope, queries } = createFixture()
    const resolver = scope.resolve<AgentReferenceResolver>(agentReferenceResolverDiKey(CUSTOMER_COMPANY_REFERENCE_RESOLVER_ID))
    expect(resolver.id).toBe('customers.company')
    expect(resolver.contractVersion).toBe(1)

    const result = await resolver.resolve(
      [
        { id: COMPANY_A, version: TS_1.toISOString() },
        { id: PERSON_A },
        { id: COMPANY_DELETED },
        { id: COMPANY_ORG_B },
        { id: 'invalid-id' },
      ],
      { tenantId: TENANT_A, organizationId: ORG_A, principal: { userId: USER_COMPANIES } },
    )

    expect(queries).toHaveLength(1)
    expect(result.get(COMPANY_A)).toEqual({ status: 'exists', version: TS_1.toISOString() })
    expect(result.get(PERSON_A)).toEqual({ status: 'not_found' })
    expect(result.get(COMPANY_DELETED)).toEqual({ status: 'not_found' })
    expect(result.get(COMPANY_ORG_B)).toEqual({ status: 'not_found' })
    expect(result.get('invalid-id')).toEqual({ status: 'not_found' })
  })

  it('resolves customers.person only for kind=person and enforces customers.people.view', async () => {
    const { scope, queries } = createFixture()
    const resolver = scope.resolve<AgentReferenceResolver>(agentReferenceResolverDiKey(CUSTOMER_PERSON_REFERENCE_RESOLVER_ID))

    const allowed = await resolver.resolve(
      [{ id: PERSON_A, version: TS_1.toISOString() }, { id: COMPANY_A }],
      { tenantId: TENANT_A, organizationId: ORG_A, principal: { userId: USER_PEOPLE } },
    )
    expect(allowed.get(PERSON_A)).toEqual({ status: 'version_mismatch', currentVersion: TS_2.toISOString() })
    expect(allowed.get(COMPANY_A)).toEqual({ status: 'not_found' })
    expect(queries).toHaveLength(1)

    queries.length = 0
    const denied = await resolver.resolve(
      [{ id: PERSON_A }],
      { tenantId: TENANT_A, organizationId: ORG_A, principal: { userId: USER_COMPANIES } },
    )
    expect(denied.get(PERSON_A)).toEqual({ status: 'not_found' })
    expect(queries).toHaveLength(0)
  })

  it('resolves customers.deal for authorized user/API key and fails closed without principal or permission', async () => {
    const { scope, queries } = createFixture()
    const resolver = scope.resolve<AgentReferenceResolver>(agentReferenceResolverDiKey(CUSTOMER_DEAL_REFERENCE_RESOLVER_ID))

    const byUser = await resolver.resolve(
      [{ id: DEAL_A }, { id: DEAL_DELETED }],
      { tenantId: TENANT_A, organizationId: ORG_A, principal: { userId: USER_DEALS } },
    )
    expect(byUser.get(DEAL_A)).toEqual({ status: 'exists', version: TS_1.toISOString() })
    expect(byUser.get(DEAL_DELETED)).toEqual({ status: 'not_found' })

    const byKey = await resolver.resolve(
      [{ id: DEAL_A }],
      { tenantId: TENANT_A, organizationId: ORG_A, principal: { userId: USER_NONE, apiKeyId: 'key-deals' } },
    )
    expect(byKey.get(DEAL_A)).toEqual({ status: 'exists', version: TS_1.toISOString() })

    queries.length = 0
    const withoutPrincipal = await resolver.resolve([{ id: DEAL_A }], { tenantId: TENANT_A, organizationId: ORG_A })
    expect(withoutPrincipal.get(DEAL_A)).toEqual({ status: 'not_found' })
    expect(queries).toHaveLength(0)
  })
})

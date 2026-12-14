/** @jest-environment node */

import { asValue, createContainer, InjectionMode } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { agentReferenceResolverDiKey, type AgentReferenceResolver } from '@open-mercato/shared/lib/ai/referenceResolver'
import { BusinessRule } from '../../data/entities'
import { register } from '../../di'
import { BUSINESS_RULE_REFERENCE_RESOLVER_ID } from '../referenceResolvers'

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
const RULE_A_ID = 'aaaa3333-0000-4000-8000-0000000000a1'
const RULE_B_ID = 'aaaa3333-0000-4000-8000-0000000000a2'
const RULE_DELETED_ID = 'aaaa3333-0000-4000-8000-0000000000a3'
const RULE_ORG_B_ID = 'aaaa3333-0000-4000-8000-0000000000a4'
const USER_RULES = 'dddd3333-0000-4000-8000-0000000000d1'
const USER_DENIED = 'dddd3333-0000-4000-8000-0000000000d2'
const TS_1 = new Date('2026-12-07T08:00:00.000Z')

function matchesValue(actual: unknown, expected: unknown): boolean {
  if (typeof expected === 'object' && expected !== null && '$in' in expected) {
    return (expected as { $in: unknown[] }).$in.includes(actual)
  }
  return (actual ?? null) === (expected ?? null)
}

function matchesWhere(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) =>
    key === '$or'
      ? (value as Row[]).some((branch) => matchesWhere(row, branch))
      : matchesValue(row[key], value),
  )
}

function createFixture() {
  const tables = new Map<unknown, Row[]>([
    [
      BusinessRule,
      [
        { id: RULE_A_ID, ruleId: 'CREDIT_LIMIT_GUARD', version: 4, tenantId: TENANT_A, organizationId: ORG_A, deletedAt: null, updatedAt: TS_1 },
        { id: RULE_B_ID, ruleId: 'DISCOUNT_CAP', version: 2, tenantId: TENANT_A, organizationId: ORG_A, deletedAt: null, updatedAt: TS_1 },
        { id: RULE_DELETED_ID, ruleId: 'DELETED_RULE', version: 1, tenantId: TENANT_A, organizationId: ORG_A, deletedAt: TS_1, updatedAt: TS_1 },
        { id: RULE_ORG_B_ID, ruleId: 'OTHER_ORG_RULE', version: 1, tenantId: TENANT_A, organizationId: ORG_B, deletedAt: null, updatedAt: TS_1 },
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
    [USER_RULES, ['business_rules.view']],
    ['api_key:key-rules', ['business_rules.view']],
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
  register(container)
  return { scope: container.createScope(), queries }
}

describe('business_rules built-in reference resolver', () => {
  it('resolves business_rules.rule by UUID id and by ruleId code in one batched query with the edit timestamp as the version', async () => {
    const { scope, queries } = createFixture()
    const resolver = scope.resolve<AgentReferenceResolver>(agentReferenceResolverDiKey(BUSINESS_RULE_REFERENCE_RESOLVER_ID))
    expect(resolver.id).toBe('business_rules.rule')
    expect(resolver.contractVersion).toBe(1)

    const result = await resolver.resolve(
      [
        { id: RULE_A_ID, version: TS_1.toISOString() },
        { id: 'DISCOUNT_CAP', version: '1' },
        { id: 'DELETED_RULE' },
        { id: RULE_ORG_B_ID },
        { id: 'OTHER_ORG_RULE' },
        { id: 'UNKNOWN_RULE' },
      ],
      { tenantId: TENANT_A, organizationId: ORG_A, principal: { userId: USER_RULES } },
    )

    expect(queries).toHaveLength(1)
    expect(result.get(RULE_A_ID)).toEqual({ status: 'exists', version: TS_1.toISOString() })
    expect(result.get('DISCOUNT_CAP')).toEqual({ status: 'version_mismatch', currentVersion: TS_1.toISOString() })
    expect(result.get('DELETED_RULE')).toEqual({ status: 'not_found' })
    expect(result.get(RULE_ORG_B_ID)).toEqual({ status: 'not_found' })
    expect(result.get('OTHER_ORG_RULE')).toEqual({ status: 'not_found' })
    expect(result.get('UNKNOWN_RULE')).toEqual({ status: 'not_found' })
  })

  it('enforces business_rules.view for user and API key principals and fails closed without principal', async () => {
    const { scope, queries } = createFixture()
    const resolver = scope.resolve<AgentReferenceResolver>(agentReferenceResolverDiKey(BUSINESS_RULE_REFERENCE_RESOLVER_ID))

    const byKey = await resolver.resolve(
      [{ id: 'CREDIT_LIMIT_GUARD' }],
      { tenantId: TENANT_A, organizationId: ORG_A, principal: { userId: USER_DENIED, apiKeyId: 'key-rules' } },
    )
    expect(byKey.get('CREDIT_LIMIT_GUARD')).toEqual({ status: 'exists', version: TS_1.toISOString() })

    queries.length = 0
    const denied = await resolver.resolve(
      [{ id: RULE_A_ID, version: TS_1.toISOString() }],
      { tenantId: TENANT_A, organizationId: ORG_A, principal: { userId: USER_DENIED } },
    )
    expect(denied.get(RULE_A_ID)).toEqual({ status: 'not_found' })
    expect(queries).toHaveLength(0)

    const noPrincipal = await resolver.resolve([{ id: 'CREDIT_LIMIT_GUARD' }], { tenantId: TENANT_A, organizationId: ORG_A })
    expect(noPrincipal.get('CREDIT_LIMIT_GUARD')).toEqual({ status: 'not_found' })
    expect(queries).toHaveLength(0)
  })
})

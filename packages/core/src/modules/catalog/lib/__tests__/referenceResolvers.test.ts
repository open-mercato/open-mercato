/** @jest-environment node */

import { asValue, createContainer, InjectionMode } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { agentReferenceResolverDiKey, type AgentReferenceResolver } from '@open-mercato/shared/lib/ai/referenceResolver'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { CatalogProduct, CatalogProductVariant } from '../../data/entities'
import { register } from '../../di'
import {
  CATALOG_PRODUCT_REFERENCE_RESOLVER_ID,
  CATALOG_VARIANT_REFERENCE_RESOLVER_ID,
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
const PRODUCT_A = 'aaaa2222-0000-4000-8000-0000000000a1'
const PRODUCT_DELETED = 'aaaa2222-0000-4000-8000-0000000000a2'
const PRODUCT_ORG_B = 'aaaa2222-0000-4000-8000-0000000000a3'
const VARIANT_A = 'bbbb2222-0000-4000-8000-0000000000b1'
const VARIANT_DELETED = 'bbbb2222-0000-4000-8000-0000000000b2'
const USER_CATALOG = 'dddd2222-0000-4000-8000-0000000000d1'
const USER_DENIED = 'dddd2222-0000-4000-8000-0000000000d2'
const TS_1 = new Date('2026-12-05T08:00:00.000Z')
const TS_2 = new Date('2026-12-06T14:45:00.000Z')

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
      CatalogProduct,
      [
        { id: PRODUCT_A, tenantId: TENANT_A, organizationId: ORG_A, deletedAt: null, updatedAt: TS_1 },
        { id: PRODUCT_DELETED, tenantId: TENANT_A, organizationId: ORG_A, deletedAt: TS_1, updatedAt: TS_1 },
        { id: PRODUCT_ORG_B, tenantId: TENANT_A, organizationId: ORG_B, deletedAt: null, updatedAt: TS_1 },
      ],
    ],
    [
      CatalogProductVariant,
      [
        { id: VARIANT_A, tenantId: TENANT_A, organizationId: ORG_A, deletedAt: null, updatedAt: TS_2 },
        { id: VARIANT_DELETED, tenantId: TENANT_A, organizationId: ORG_A, deletedAt: TS_2, updatedAt: TS_2 },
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
    [USER_CATALOG, ['catalog.products.view']],
    ['api_key:key-catalog', ['catalog.products.view']],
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

describe('catalog built-in reference resolvers', () => {
  it('resolves catalog.product in one batched query with scoping, soft-delete, and RBAC checks', async () => {
    const { scope, queries } = createFixture()
    const resolver = scope.resolve<AgentReferenceResolver>(agentReferenceResolverDiKey(CATALOG_PRODUCT_REFERENCE_RESOLVER_ID))
    expect(resolver.id).toBe('catalog.product')
    expect(resolver.contractVersion).toBe(1)

    const result = await resolver.resolve(
      [
        { id: PRODUCT_A, version: TS_1.toISOString() },
        { id: PRODUCT_DELETED },
        { id: PRODUCT_ORG_B },
        { id: 'sku-not-a-uuid' },
      ],
      { tenantId: TENANT_A, organizationId: ORG_A, principal: { userId: USER_CATALOG } },
    )
    expect(queries).toHaveLength(1)
    expect(result.get(PRODUCT_A)).toEqual({ status: 'exists', version: TS_1.toISOString() })
    expect(result.get(PRODUCT_DELETED)).toEqual({ status: 'not_found' })
    expect(result.get(PRODUCT_ORG_B)).toEqual({ status: 'not_found' })
    expect(result.get('sku-not-a-uuid')).toEqual({ status: 'not_found' })

    queries.length = 0
    const denied = await resolver.resolve(
      [{ id: PRODUCT_A }],
      { tenantId: TENANT_A, organizationId: ORG_A, principal: { userId: USER_DENIED } },
    )
    expect(denied.get(PRODUCT_A)).toEqual({ status: 'not_found' })
    expect(queries).toHaveLength(0)
  })

  it('resolves catalog.variant with version mismatch reporting and API key / fail-closed principal handling', async () => {
    const { scope, queries } = createFixture()
    const resolver = scope.resolve<AgentReferenceResolver>(agentReferenceResolverDiKey(CATALOG_VARIANT_REFERENCE_RESOLVER_ID))
    expect(resolver.id).toBe('catalog.variant')

    const result = await resolver.resolve(
      [{ id: VARIANT_A, version: TS_1.toISOString() }, { id: VARIANT_DELETED }],
      { tenantId: TENANT_A, organizationId: ORG_A, principal: { userId: USER_DENIED, apiKeyId: 'key-catalog' } },
    )
    expect(queries).toHaveLength(1)
    expect(result.get(VARIANT_A)).toEqual({ status: 'version_mismatch', currentVersion: TS_2.toISOString() })
    expect(result.get(VARIANT_DELETED)).toEqual({ status: 'not_found' })

    queries.length = 0
    const noPrincipal = await resolver.resolve([{ id: VARIANT_A }], { tenantId: TENANT_A, organizationId: ORG_A })
    expect(noPrincipal.get(VARIANT_A)).toEqual({ status: 'not_found' })
    expect(queries).toHaveLength(0)
  })
})

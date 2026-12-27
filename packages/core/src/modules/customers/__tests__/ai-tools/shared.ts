/**
 * Shared test helpers for the customers AI tool pack tests.
 */
import features from '../../acl'
import dictionaryFeatures from '../../../dictionaries/acl'
import channelFeatures from '../../../communication_channels/acl'

export type FakeCtx = {
  tenantId: string | null
  organizationId: string | null
  allowedOrganizationIds?: string[]
  userId: string | null
  container: { resolve: jest.Mock }
  userFeatures: string[]
  isSuperAdmin: boolean
  em: {
    count: jest.Mock
    persist: jest.Mock
    flush: jest.Mock
  }
  queryEngine: {
    query: jest.Mock
  }
}

export function makeCtx(overrides: Partial<FakeCtx & { organizationId: string | null }> = {}): FakeCtx {
  const em: any = {
    count: jest.fn().mockResolvedValue(0),
    persist: jest.fn(function (this: any) {
      return em
    }),
    flush: jest.fn().mockResolvedValue(undefined),
  }
  const queryEngine = {
    query: jest.fn().mockResolvedValue({ items: [], total: 0 }),
  }
  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'moduleConfigService') return undefined
      if (name === 'em') return em
      if (name === 'queryEngine') return queryEngine
      throw new Error(`unexpected resolve: ${name}`)
    }),
  }
  return {
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userId: 'user-1',
    container: container as any,
    userFeatures: ['customers.people.view', 'customers.companies.view', 'customers.deals.view'],
    isSuperAdmin: false,
    em,
    queryEngine,
    ...overrides,
  }
}

export const knownFeatureIds = new Set([...features, ...dictionaryFeatures, ...channelFeatures].map((entry) => entry.id))

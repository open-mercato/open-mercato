/** @jest-environment node */

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { createContainer, asValue } from 'awilix'
import {
  registerAclFeatureCatalogProvider,
  resolveAclFeatureCatalogProviders,
} from '@open-mercato/shared/lib/auth/featureCatalog'
import { createFieldFeatureCatalogProvider, fieldFeatureCatalogItems } from '../services/fieldFeatureCatalog'
import { registerAccessScopeDeclarationEntries, resetAccessScopeRegistryForTests } from '../lib/registry'
import fixtureAccessScopes from '../../access_scope_fixtures/data/access-scopes'

const TENANT = '10000000-0000-4000-8000-000000000001'
const DEAL = 'customers:customer_deal'

const translate = (key: string, fallback: string, params?: Record<string, string>) => (
  `${key}|${fallback.replace(/\{(\w+)\}/g, (_match, name: string) => params?.[name] ?? '')}`
)

function containerWithEm() {
  const container = createContainer()
  container.register('em', asValue({ fork: () => ({}) }))
  return container
}

beforeEach(() => {
  registerAccessScopeDeclarationEntries([{ moduleId: 'access_scope_fixtures', declarations: fixtureAccessScopes }])
})

afterEach(() => {
  resetAccessScopeRegistryForTests()
})

describe('field feature catalog provider', () => {
  test('lists reveal and edit for masked or hidden fields and only edit for read-only fields, with translated titles', () => {
    const items = fieldFeatureCatalogItems([
      { entityId: DEAL, field: 'value_amount', defaultAccess: 'masked' },
      { entityId: DEAL, field: 'probability', defaultAccess: 'read_only' },
      { entityId: DEAL, field: 'weighted_value', defaultAccess: 'hidden' },
    ], translate)
    expect(items.map((item) => item.id)).toEqual([
      'access_scopes.fields.customers:customer_deal.probability.edit',
      'access_scopes.fields.customers:customer_deal.value_amount.edit',
      'access_scopes.fields.customers:customer_deal.value_amount.reveal',
      'access_scopes.fields.customers:customer_deal.weighted_value.edit',
      'access_scopes.fields.customers:customer_deal.weighted_value.reveal',
    ])
    expect(items.every((item) => item.module === 'access_scopes')).toBe(true)
    expect(items.find((item) => item.id.endsWith('value_amount.reveal'))?.title)
      .toBe('access_scopes.fieldFeatures.reveal|Reveal field value_amount of customers:customer_deal')
  })

  test('skips stored policies of fields that are no longer eligible', () => {
    const items = fieldFeatureCatalogItems([{ entityId: DEAL, field: 'title', defaultAccess: 'masked' }], translate)
    expect(items).toEqual([])
  })

  test('lists only fields with a stored policy of the requested tenant', async () => {
    const loadPolicies = jest.fn(async () => [{ entityId: DEAL, field: 'description', defaultAccess: 'hidden' }])
    const provider = createFieldFeatureCatalogProvider({ loadPolicies, resolveTranslate: async () => translate })
    const items = await provider.listFeatures({ tenantId: TENANT, container: containerWithEm() })
    expect(loadPolicies).toHaveBeenCalledWith(expect.anything(), TENANT, [DEAL])
    expect(items.map((item) => item.id)).toEqual([
      'access_scopes.fields.customers:customer_deal.description.edit',
      'access_scopes.fields.customers:customer_deal.description.reveal',
    ])
  })

  test('lists nothing without a tenant or without stored policies', async () => {
    const loadPolicies = jest.fn(async () => [])
    const provider = createFieldFeatureCatalogProvider({ loadPolicies, resolveTranslate: async () => translate })
    await expect(provider.listFeatures({ tenantId: null, container: containerWithEm() })).resolves.toEqual([])
    expect(loadPolicies).not.toHaveBeenCalled()
    await expect(provider.listFeatures({ tenantId: TENANT, container: containerWithEm() })).resolves.toEqual([])
  })

  test('registers once in the shared provider list', () => {
    const container = createContainer()
    const provider = createFieldFeatureCatalogProvider()
    registerAclFeatureCatalogProvider(container, provider)
    registerAclFeatureCatalogProvider(container, provider)
    expect(resolveAclFeatureCatalogProviders(container)).toEqual([provider])
  })
})

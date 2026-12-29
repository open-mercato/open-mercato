import { randomUUID } from 'node:crypto'
import { expect, test as base } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createApiKeyFixture } from '@open-mercato/core/helpers/integration/apiKeysFixtures'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { createBusinessRuleFixture, deleteBusinessRuleIfExists } from '@open-mercato/core/helpers/integration/businessRulesFixtures'
import { createProductFixture, createVariantFixture } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { createCompanyFixture, createDealFixture, createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withNextRuntime } from '@open-mercato/core/helpers/integration/nextRuntime'
import { createSalesOrderFixture, createSalesQuoteFixture } from '@open-mercato/core/helpers/integration/salesFixtures'
import {
  agentReferenceResolverDiKey,
  type AgentReferenceResolver,
  type ReferenceLookup,
  type ReferenceResolverScope,
} from '@open-mercato/shared/lib/ai/referenceResolver'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { buildBusinessRulePayload } from './helpers/businessRulesApi'

export const integrationMeta = {
  dependsOnModules: ['business_rules', 'customers', 'catalog', 'sales', 'auth', 'api_keys', 'directory'],
}

type ContainerModule = typeof import('@open-mercato/shared/lib/di/container')

const test = base.extend<object, { createContainer: ContainerModule['createRequestContainer'] }>({
  createContainer: [async ({}, use) => {
    const { bootstrapFromAppRoot } = await importFromAppRuntime<
      typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    >('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    await withNextRuntime(async () => {
      await bootstrapFromAppRoot(resolveAppRoot())
      const { createRequestContainer } = await importFromAppRuntime<ContainerModule>('@open-mercato/shared/lib/di/container')
      await use(createRequestContainer)
    })
  }, { scope: 'worker', timeout: 120_000 }],
})

async function resolveReferences(
  createContainer: ContainerModule['createRequestContainer'],
  resolverId: string,
  refs: ReferenceLookup[],
  scope: ReferenceResolverScope,
) {
  const container = await createContainer()
  try {
    const resolver = container.resolve<AgentReferenceResolver>(agentReferenceResolverDiKey(resolverId))
    return await resolver.resolve(refs, scope)
  } finally {
    await container.dispose()
  }
}

test('TC-BR-020: core reference resolvers authorize lookups and isolate organizations', async ({ request, createContainer }) => {
  const token = await getAuthToken(request, 'admin')
  const { userId, ...scope } = getTokenScope(token)
  const principal = { userId }
  const stamp = randomUUID()
  const records: { resolver: string; path: string; id: string }[] = []
  let otherOrganization: string | null = null
  let narrowRole: string | null = null
  let narrowUser: string | null = null
  let narrowKey: string | null = null

  try {
    const companyId = await createCompanyFixture(request, token, `Reference ${stamp}`)
    records.push({ resolver: 'customers.company', path: '/api/customers/companies', id: companyId })
    const personId = await createPersonFixture(request, token, {
      firstName: 'Reference', lastName: stamp, displayName: `Reference ${stamp}`,
    })
    records.push({ resolver: 'customers.person', path: '/api/customers/people', id: personId })
    const dealId = await createDealFixture(request, token, { title: `Reference ${stamp}` })
    records.push({ resolver: 'customers.deal', path: '/api/customers/deals', id: dealId })
    const orderId = await createSalesOrderFixture(request, token)
    records.push({ resolver: 'sales.order', path: '/api/sales/orders', id: orderId })
    const quoteId = await createSalesQuoteFixture(request, token)
    records.push({ resolver: 'sales.quote', path: '/api/sales/quotes', id: quoteId })
    const productId = await createProductFixture(request, token, { title: `Reference ${stamp}`, sku: stamp })
    records.push({ resolver: 'catalog.product', path: '/api/catalog/products', id: productId })
    const variantId = await createVariantFixture(request, token, { productId, name: 'Reference', sku: `variant-${stamp}` })
    records.push({ resolver: 'catalog.variant', path: '/api/catalog/variants', id: variantId })
    const ruleId = await createBusinessRuleFixture(request, token, buildBusinessRulePayload(stamp))
    records.push({ resolver: 'business_rules.rule', path: '/api/business_rules/rules', id: ruleId })

    otherOrganization = await createOrganizationFixture(request, token, {
      name: `Reference ${stamp}`, tenantId: scope.tenantId,
    })
    narrowRole = await createRoleFixture(request, token, { name: `Reference ${stamp}`, tenantId: scope.tenantId })
    await setRoleAclFeatures(request, token, {
      roleId: narrowRole, features: ['customers.companies.view'], organizations: [scope.organizationId],
    })
    narrowUser = await createUserFixture(request, token, {
      email: `reference-${stamp}@example.com`,
      password: `Qa!1${randomUUID()}`,
      organizationId: scope.organizationId,
      roles: [narrowRole],
    })
    narrowKey = (await createApiKeyFixture(request, token, `Reference ${stamp}`, [narrowRole])).id

    for (const { resolver, id } of records) {
      const refs = [{ id }]
      const allowed = await resolveReferences(createContainer, resolver, refs, { ...scope, principal })
      expect(allowed.get(id), resolver).toEqual({ status: 'exists', version: expect.any(String) })

      const outsideOrg = await resolveReferences(createContainer, resolver, refs, {
        ...scope, organizationId: otherOrganization, principal,
      })
      expect(outsideOrg.get(id), resolver).toEqual({ status: 'not_found' })

      for (const restricted of [{ userId: narrowUser }, { userId, apiKeyId: narrowKey }]) {
        const resolved = await resolveReferences(createContainer, resolver, refs, { ...scope, principal: restricted })
        expect(resolved.get(id), resolver).toEqual(resolver === 'customers.company' ? allowed.get(id) : { status: 'not_found' })
      }
    }

    const company = await resolveReferences(createContainer, 'customers.company', [
      { id: personId }, { id: 'invalid-uuid' },
    ], { ...scope, principal })
    expect([...company.values()]).toEqual([{ status: 'not_found' }, { status: 'not_found' }])

    await deleteEntityIfExists(request, token, '/api/customers/companies', companyId)
    const deleted = await resolveReferences(createContainer, 'customers.company', [{ id: companyId }], { ...scope, principal })
    expect(deleted.get(companyId)).toEqual({ status: 'not_found' })
  } finally {
    if (narrowKey) await deleteEntityIfExists(request, token, '/api/api_keys/keys', narrowKey)
    await deleteUserIfExists(request, token, narrowUser)
    await deleteRoleIfExists(request, token, narrowRole)
    await deleteOrganizationIfExists(request, token, otherOrganization)
    for (const { path, id } of records.reverse()) await deleteEntityIfExists(request, token, path, id)
  }
})

test('TC-BR-020: editing a rule invalidates pins by UUID and rule code', async ({ request, createContainer }) => {
  const token = await getAuthToken(request, 'admin')
  const { userId, ...scope } = getTokenScope(token)
  const resolverScope = { ...scope, principal: { userId } }
  const payload = buildBusinessRulePayload(randomUUID())
  const id = await createBusinessRuleFixture(request, token, payload)

  try {
    const refs = [{ id }, { id: payload.ruleId }]
    const before = await resolveReferences(createContainer, 'business_rules.rule', refs, resolverScope)
    const initial = before.get(id)
    expect(initial).toEqual({ status: 'exists', version: expect.any(String) })
    if (initial?.status !== 'exists' || !initial.version) throw new Error('[internal] Missing rule version')
    expect(before.get(payload.ruleId)).toEqual(initial)
    const version = initial.version

    const updated = await apiRequest(request, 'PUT', '/api/business_rules/rules', {
      token,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: version },
      data: { id, conditionExpression: { field: 'status', operator: '=', value: 'INACTIVE' } },
    })
    expect(updated.ok(), await updated.text()).toBe(true)

    const current = await resolveReferences(createContainer, 'business_rules.rule',
      refs.map((ref) => ({ ...ref, version })), resolverScope)
    for (const ref of refs) {
      expect(current.get(ref.id)).toEqual({ status: 'version_mismatch', currentVersion: expect.any(String) })
    }
  } finally {
    await deleteBusinessRuleIfExists(request, token, id)
  }
})

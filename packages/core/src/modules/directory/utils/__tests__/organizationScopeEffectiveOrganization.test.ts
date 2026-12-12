/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type {
  EffectiveOrganizationResolution,
  ResolveEffectiveOrganizationInput,
} from '@open-mercato/shared/lib/access/effectiveOrganization'
import { resolveFeatureCheckContext, resolveOrganizationScopeForRequest } from '../organizationScope'

const HOME_ID = '00000000-0000-4000-8000-000000000001'
const ORG_A_ID = '00000000-0000-4000-8000-000000000002'
const ORG_B_ID = '00000000-0000-4000-8000-000000000003'

const ALL_ORGS = [
  { id: HOME_ID, descendantIds: [] as string[] },
  { id: ORG_A_ID, descendantIds: [] as string[] },
  { id: ORG_B_ID, descendantIds: [] as string[] },
]

function createMockEm() {
  return {
    find: jest.fn((_entity: unknown, filter: { id?: { $in: string[] } }) => {
      const requestedIds = filter?.id?.$in
      return Promise.resolve(requestedIds ? ALL_ORGS.filter((row) => requestedIds.includes(row.id)) : ALL_ORGS)
    }),
  } as unknown as EntityManager
}

function createContainer(options: {
  resolveEffectiveOrganization?: (input: ResolveEffectiveOrganizationInput) => Promise<EffectiveOrganizationResolution>
} = {}) {
  const em = createMockEm()
  const rbac: Record<string, unknown> = {
    loadAcl: jest.fn(async () => ({ isSuperAdmin: false, features: ['example.view'], organizations: [HOME_ID, ORG_A_ID, ORG_B_ID] })),
    resolveFeatureOrganizationAccess: jest.fn(async () => ({
      unrestricted: false,
      filterOrganizationIds: () => [ORG_A_ID],
    })),
  }
  if (options.resolveEffectiveOrganization) {
    rbac.resolveEffectiveOrganization = jest.fn(options.resolveEffectiveOrganization)
  }
  const container = {
    resolve: (name: string) => {
      if (name === 'em') return em
      if (name === 'rbacService') return rbac
      throw new Error(`Unexpected dependency: ${name}`)
    },
  } as unknown as AwilixContainer
  return { container, rbac }
}

function createAuth(): AuthContext {
  return { sub: 'user-1', tenantId: 'tenant-1', orgId: HOME_ID, isSuperAdmin: false } as AuthContext
}

function createRequest(options: { cookieOrganizationId?: string; headerOrganizationId?: string; method?: string }) {
  return {
    method: options.method ?? 'GET',
    headers: {
      get: (name: string) => {
        if (name === 'cookie') return options.cookieOrganizationId ? `om_selected_org=${options.cookieOrganizationId}` : null
        if (name === 'x-om-effective-organization') return options.headerOrganizationId ?? null
        return null
      },
    },
  }
}

describe('resolveFeatureCheckContext without an effective organization override', () => {
  it('keeps the backend page decision unchanged when the page passes its required features', async () => {
    const withoutFeatures = createContainer()
    const withFeatures = createContainer()
    const auth = createAuth()

    const baseline = await resolveFeatureCheckContext({ container: withoutFeatures.container, auth, selectedId: ORG_B_ID })
    const pageDecision = await resolveFeatureCheckContext({
      container: withFeatures.container,
      auth,
      selectedId: ORG_B_ID,
      requiredFeatures: ['example.view'],
    })

    expect(pageDecision).toEqual(baseline)
    expect(withFeatures.rbac.resolveFeatureOrganizationAccess).not.toHaveBeenCalled()
  })

  it('keeps the backend page decision unchanged when nothing is selected', async () => {
    const withoutFeatures = createContainer()
    const withFeatures = createContainer()
    const auth = createAuth()

    const baseline = await resolveFeatureCheckContext({ container: withoutFeatures.container, auth, selectedId: null })
    const pageDecision = await resolveFeatureCheckContext({
      container: withFeatures.container,
      auth,
      selectedId: null,
      requiredFeatures: ['example.view'],
    })

    expect(pageDecision).toEqual(baseline)
  })

  it('ignores the effective organization header', async () => {
    const auth = createAuth()
    const plain = await resolveFeatureCheckContext({
      container: createContainer().container,
      auth,
      request: createRequest({ cookieOrganizationId: ORG_B_ID }),
      requiredFeatures: ['example.view'],
    })
    const withHeader = await resolveFeatureCheckContext({
      container: createContainer().container,
      auth,
      request: createRequest({ cookieOrganizationId: ORG_B_ID, headerOrganizationId: ORG_A_ID }),
      requiredFeatures: ['example.view'],
    })

    expect(withHeader).toEqual(plain)
    expect(withHeader.organizationId).toBe(ORG_B_ID)
    expect(withHeader).not.toHaveProperty('adjusted')
  })
})

describe('resolveFeatureCheckContext with an effective organization override', () => {
  it('delegates with the cookie, the parsed header, the method and the required features', async () => {
    const { container, rbac } = createContainer({
      resolveEffectiveOrganization: async () => ({
        organizationId: ORG_A_ID,
        allowedOrganizationIds: [ORG_A_ID, ORG_B_ID],
        adjusted: false,
      }),
    })
    const auth = createAuth()
    const request = createRequest({ cookieOrganizationId: ORG_B_ID, headerOrganizationId: ORG_A_ID, method: 'post' })

    const featureContext = await resolveFeatureCheckContext({ container, auth, request, requiredFeatures: ['example.view'] })

    expect(rbac.resolveEffectiveOrganization).toHaveBeenCalledWith({
      auth,
      tenantId: 'tenant-1',
      cookieOrganizationId: ORG_B_ID,
      headerOrganizationId: ORG_A_ID,
      requiredFeatures: ['example.view'],
      method: 'POST',
    })
    expect(featureContext.organizationId).toBe(ORG_A_ID)
    expect(featureContext.scope.selectedId).toBe(ORG_A_ID)
    expect(featureContext.allowedOrganizationIds).toEqual([ORG_A_ID, ORG_B_ID])
    expect(featureContext).not.toHaveProperty('adjusted')
    expect(rbac.resolveFeatureOrganizationAccess).not.toHaveBeenCalled()

    const handlerScope = await resolveOrganizationScopeForRequest({ container, auth, request })
    expect(handlerScope).toEqual(featureContext.scope)
  })

  it('passes a null header organization when the header is not a uuid', async () => {
    const { container, rbac } = createContainer({
      resolveEffectiveOrganization: async () => ({ organizationId: null, allowedOrganizationIds: null, adjusted: false }),
    })

    await resolveFeatureCheckContext({
      container,
      auth: createAuth(),
      request: createRequest({ headerOrganizationId: 'not-a-uuid' }),
      requiredFeatures: ['example.view'],
    })

    expect(rbac.resolveEffectiveOrganization).toHaveBeenCalledWith(expect.objectContaining({ headerOrganizationId: null }))
  })

  it('forwards legacy feature sets to the delegated resolver', async () => {
    const { container, rbac } = createContainer({
      resolveEffectiveOrganization: async () => ({ organizationId: null, allowedOrganizationIds: null, adjusted: false }),
    })

    await resolveFeatureCheckContext({
      container,
      auth: createAuth(),
      request: createRequest({}),
      requiredFeatures: ['example.items.view'],
      legacyFeatureSets: [['example.view']],
    })

    expect(rbac.resolveEffectiveOrganization).toHaveBeenCalledWith(
      expect.objectContaining({ requiredFeatures: ['example.items.view'], legacyFeatureSets: [['example.view']] }),
    )
  })

  it('narrows the read scope to the allowed organizations when nothing is effective', async () => {
    const { container } = createContainer({
      resolveEffectiveOrganization: async () => ({ organizationId: null, allowedOrganizationIds: [ORG_B_ID], adjusted: false }),
    })

    const featureContext = await resolveFeatureCheckContext({
      container,
      auth: createAuth(),
      request: createRequest({}),
      requiredFeatures: ['example.view'],
    })

    expect(featureContext.organizationId).toBeNull()
    expect(featureContext.scope.filterIds).toEqual([ORG_B_ID])
    expect(featureContext.allowedOrganizationIds).toEqual([ORG_B_ID])
  })

  it('never widens the read scope beyond the base allowed organizations', async () => {
    const FOREIGN_ID = '00000000-0000-4000-8000-000000000099'
    const { container } = createContainer({
      resolveEffectiveOrganization: async () => ({
        organizationId: null,
        allowedOrganizationIds: [ORG_B_ID, FOREIGN_ID],
        adjusted: false,
      }),
    })

    const featureContext = await resolveFeatureCheckContext({
      container,
      auth: createAuth(),
      request: createRequest({}),
      requiredFeatures: ['example.view'],
    })

    expect(featureContext.scope.filterIds).toEqual([ORG_B_ID])
    expect(featureContext.allowedOrganizationIds).toEqual([ORG_B_ID])
  })

  it('never widens the allowed organizations of a selected organization', async () => {
    const FOREIGN_ID = '00000000-0000-4000-8000-000000000099'
    const { container } = createContainer({
      resolveEffectiveOrganization: async () => ({
        organizationId: ORG_A_ID,
        allowedOrganizationIds: [ORG_A_ID, FOREIGN_ID],
        adjusted: false,
      }),
    })

    const featureContext = await resolveFeatureCheckContext({
      container,
      auth: createAuth(),
      request: createRequest({ cookieOrganizationId: ORG_A_ID }),
      requiredFeatures: ['example.view'],
    })

    expect(featureContext.allowedOrganizationIds).not.toContain(FOREIGN_ID)
    expect(featureContext.allowedOrganizationIds).toContain(ORG_A_ID)
  })

  it('reports and binds an adjusted selection', async () => {
    const { container, rbac } = createContainer({
      resolveEffectiveOrganization: async () => ({ organizationId: ORG_A_ID, allowedOrganizationIds: [ORG_A_ID], adjusted: true }),
    })
    const auth = createAuth()
    const request = createRequest({ cookieOrganizationId: ORG_B_ID })

    const featureContext = await resolveFeatureCheckContext({ container, auth, request, requiredFeatures: ['example.view'] })
    const handlerContext = await resolveFeatureCheckContext({ container, auth, request })

    expect(featureContext.adjusted).toBe(true)
    expect(handlerContext.adjusted).toBe(true)
    expect(handlerContext.organizationId).toBe(ORG_A_ID)
    expect(rbac.resolveEffectiveOrganization).toHaveBeenCalledTimes(1)
  })

  it('reports an organization outside the scope', async () => {
    const { container } = createContainer({
      resolveEffectiveOrganization: async () => ({
        organizationId: null,
        allowedOrganizationIds: [ORG_A_ID],
        adjusted: false,
        outsideScope: true,
      }),
    })

    const featureContext = await resolveFeatureCheckContext({
      container,
      auth: createAuth(),
      request: createRequest({ headerOrganizationId: ORG_B_ID }),
      requiredFeatures: ['example.view'],
    })

    expect(featureContext.outsideScope).toBe(true)
  })
})

describe('resolveFeatureCheckContext with an override that has no opinion', () => {
  it.each([
    ['a selected organization', { cookieOrganizationId: ORG_B_ID }],
    ['nothing selected', {}],
    ['an effective organization header', { cookieOrganizationId: ORG_B_ID, headerOrganizationId: ORG_A_ID }],
  ])('matches the built-in decision with %s', async (_label, requestOptions) => {
    const auth = createAuth()
    const baseline = await resolveFeatureCheckContext({
      container: createContainer().container,
      auth,
      request: createRequest(requestOptions),
      requiredFeatures: ['example.view'],
    })
    const deferring = createContainer({ resolveEffectiveOrganization: async () => null })
    const decision = await resolveFeatureCheckContext({
      container: deferring.container,
      auth,
      request: createRequest(requestOptions),
      requiredFeatures: ['example.view'],
    })

    expect(deferring.rbac.resolveEffectiveOrganization).toHaveBeenCalledTimes(1)
    expect(decision).toEqual(baseline)
  })
})

/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { RoleAcl, User, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isCrudHttpError, type CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  resolveAuthorizedOrganizationIdForRequest,
  resolveFeatureCheckContext,
} from '../organizationScope'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string) => `translated:${key}` })),
}))

const ORG_A_ID = '00000000-0000-4000-8000-0000000000a1'
const ORG_B_ID = '00000000-0000-4000-8000-0000000000b2'
const DEAD_ORG_ID = '00000000-0000-4000-8000-0000000000d4'

type OrgRow = { id: string; descendantIds: string[]; ancestorIds: string[] }

const ORGANIZATIONS: OrgRow[] = [
  { id: ORG_A_ID, descendantIds: [], ancestorIds: [] },
  { id: ORG_B_ID, descendantIds: [], ancestorIds: [] },
]

function filterOrganizations(where: { id?: { $in?: string[] } } | undefined): OrgRow[] {
  const requestedIds = where?.id?.$in
  return requestedIds
    ? ORGANIZATIONS.filter((organization) => requestedIds.includes(organization.id))
    : ORGANIZATIONS
}

function createAuth(overrides: Partial<AuthContext> & { sub: string }): AuthContext {
  return {
    tenantId: 'tenant-1',
    orgId: ORG_A_ID,
    isSuperAdmin: false,
    ...overrides,
  } as AuthContext
}

function requestSelecting(organizationId: string | null, method = 'GET') {
  return {
    method,
    headers: {
      get: (name: string) => (name === 'cookie' && organizationId ? `om_selected_org=${organizationId}` : null),
    },
  }
}

function createAclContainer(organizations: string[] | null) {
  const em = { find: jest.fn(async (_entity: unknown, where: { id?: { $in?: string[] } }) => filterOrganizations(where)) }
  const rbac = {
    loadAcl: jest.fn(async () => ({ isSuperAdmin: false, features: ['payment_gateways.*'], organizations })),
  }
  const resolve = jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'rbacService') return rbac
    throw new Error(`Unexpected dependency: ${name}`)
  })
  return { container: { resolve } as unknown as AwilixContainer, em, rbac, resolve }
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('[internal] expected the promise to reject')
}

describe('resolveAuthorizedOrganizationIdForRequest', () => {
  it('returns the selected organization instead of the home organization', async () => {
    const { container } = createAclContainer([ORG_A_ID, ORG_B_ID])
    const auth = createAuth({ sub: 'user-selected' })

    await expect(resolveAuthorizedOrganizationIdForRequest({
      container,
      auth,
      request: requestSelecting(ORG_B_ID),
    })).resolves.toBe(ORG_B_ID)
  })

  it('returns the first allowed organization when the home organization is outside the allowed set', async () => {
    const { container } = createAclContainer([ORG_B_ID])
    const auth = createAuth({ sub: 'user-home-not-allowed' })

    await expect(resolveAuthorizedOrganizationIdForRequest({
      container,
      auth,
      request: requestSelecting(null),
    })).resolves.toBe(ORG_B_ID)
  })

  it('keeps the home organization when it is allowed and nothing is selected', async () => {
    const { container } = createAclContainer([ORG_A_ID, ORG_B_ID])
    const auth = createAuth({ sub: 'user-home' })

    await expect(resolveAuthorizedOrganizationIdForRequest({
      container,
      auth,
      request: requestSelecting(null),
    })).resolves.toBe(ORG_A_ID)
  })

  it('rejects a selection the caller cannot use with 422 and clears the stale cookie on reads', async () => {
    const { container } = createAclContainer([ORG_A_ID])
    const auth = createAuth({ sub: 'user-rejected' })

    const error = await captureError(resolveAuthorizedOrganizationIdForRequest({
      container,
      auth,
      request: requestSelecting(DEAD_ORG_ID),
    }))

    expect(isCrudHttpError(error)).toBe(true)
    expect(error).toMatchObject({
      status: 422,
      body: {
        code: 'organization_selection_invalid',
        error: 'translated:directory.errors.organizationSelectionInvalid',
      },
    })
    expect(new Headers((error as CrudHttpError).headers).get('set-cookie'))
      .toBe('om_selected_org=; Path=/; Max-Age=0; SameSite=Lax')
  })

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('requires valid reselection without clearing the stale cookie on %s', async (method) => {
    const { container } = createAclContainer([ORG_A_ID])
    const auth = createAuth({ sub: `user-rejected-${method}` })

    const error = await captureError(resolveAuthorizedOrganizationIdForRequest({
      container,
      auth,
      request: requestSelecting(DEAD_ORG_ID, method),
    }))

    expect(error).toMatchObject({ status: 422, body: { code: 'organization_selection_invalid' } })
    expect(new Headers((error as CrudHttpError).headers).get('set-cookie')).toBeNull()
  })

  it('rejects an explicitly empty organization scope with 403', async () => {
    const { container } = createAclContainer([])
    const auth = createAuth({ sub: 'user-empty' })

    const error = await captureError(resolveAuthorizedOrganizationIdForRequest({
      container,
      auth,
      request: requestSelecting(null),
    }))

    expect(isCrudHttpError(error)).toBe(true)
    expect((error as { status: number }).status).toBe(403)
  })

  it('returns null without resolving anything for an unauthenticated request', async () => {
    const { container, resolve } = createAclContainer([ORG_A_ID])

    await expect(resolveAuthorizedOrganizationIdForRequest({
      container,
      auth: null,
      request: requestSelecting(ORG_A_ID),
    })).resolves.toBeNull()
    expect(resolve).not.toHaveBeenCalled()
  })

  it('reuses the scope the dispatcher bound to the request without another query', async () => {
    const { container, em, rbac } = createAclContainer([ORG_B_ID])
    const featureRbac = rbac as typeof rbac & { resolveFeatureOrganizationAccess: jest.Mock }
    featureRbac.resolveFeatureOrganizationAccess = jest.fn(async () => ({
      unrestricted: false,
      filterOrganizationIds: () => [ORG_B_ID],
    }))
    const auth = createAuth({ sub: 'user-bound' })
    const request = requestSelecting(null)

    const dispatcherContext = await resolveFeatureCheckContext({
      container,
      auth,
      request,
      requiredFeatures: ['payment_gateways.manage'],
    })
    const loadAclCalls = rbac.loadAcl.mock.calls.length
    const findCalls = em.find.mock.calls.length

    await expect(resolveAuthorizedOrganizationIdForRequest({ container, auth, request }))
      .resolves.toBe(dispatcherContext.organizationId)
    expect(dispatcherContext.organizationId).toBe(ORG_B_ID)
    expect(rbac.loadAcl.mock.calls.length).toBe(loadAclCalls)
    expect(em.find.mock.calls.length).toBe(findCalls)
  })

  describe('superadmin', () => {
    it('keeps auth.orgId, which already follows the selected organization, without resolving a scope', async () => {
      const { container, resolve } = createAclContainer(null)
      const auth = createAuth({ sub: 'superadmin', orgId: ORG_B_ID, isSuperAdmin: true })

      await expect(resolveAuthorizedOrganizationIdForRequest({
        container,
        auth,
        request: requestSelecting(ORG_B_ID),
      })).resolves.toBe(ORG_B_ID)
      expect(resolve).not.toHaveBeenCalled()
    })

    it('falls back to the actor organization for an all-organizations selection by default', async () => {
      const { container } = createAclContainer(null)
      const auth = createAuth({
        sub: 'superadmin',
        orgId: null,
        actorOrgId: ORG_A_ID,
        actorTenantId: 'tenant-1',
        isSuperAdmin: true,
      })

      await expect(resolveAuthorizedOrganizationIdForRequest({
        container,
        auth,
        request: requestSelecting(null),
      })).resolves.toBe(ORG_A_ID)
    })

    it('keeps the tenant-wide null organization when the route allows all organizations', async () => {
      const { container } = createAclContainer(null)
      const auth = createAuth({
        sub: 'superadmin',
        orgId: null,
        actorOrgId: ORG_A_ID,
        actorTenantId: 'tenant-1',
        isSuperAdmin: true,
      })

      await expect(resolveAuthorizedOrganizationIdForRequest({
        container,
        auth,
        request: requestSelecting(null),
        allowAllOrganizations: true,
      })).resolves.toBeNull()
    })
  })
})

describe('resolveAuthorizedOrganizationIdForRequest with organization-scoped role grants (#12014)', () => {
  type RbacGrantEm = {
    fork: () => RbacGrantEm
    findOne: jest.Mock
    find: jest.Mock
  }

  const refundFeature = 'payment_gateways.refund'

  function createRbacContainer() {
    const user = { id: 'user-split', tenantId: 'tenant-1', organizationId: ORG_A_ID }
    const visibilityRole = { id: 'role-visibility' }
    const storeBRole = { id: 'role-store-b-payments' }
    const roleAcls = [
      {
        role: visibilityRole,
        isSuperAdmin: false,
        featuresJson: ['payment_gateways.view'],
        organizationsJson: [ORG_A_ID, ORG_B_ID],
      },
      {
        role: storeBRole,
        isSuperAdmin: false,
        featuresJson: [refundFeature],
        organizationsJson: [ORG_B_ID],
      },
    ]
    const em: RbacGrantEm = {
      fork: () => em,
      findOne: jest.fn(async (entity: unknown) => (entity === User ? user : null)),
      find: jest.fn(async (entity: unknown, where: { id?: { $in?: string[] } } | undefined) => {
        if (entity === UserRole) return [{ role: visibilityRole }, { role: storeBRole }]
        if (entity === RoleAcl) return roleAcls
        if (entity === Organization) return filterOrganizations(where)
        return []
      }),
    }
    const rbac = new RbacService(em as unknown as EntityManager)
    const container = {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'rbacService') return rbac
        throw new Error(`Unexpected dependency: ${name}`)
      },
    } as unknown as AwilixContainer
    return { container, rbac }
  }

  it('returns the organization the refund feature was authorized in, not the home organization', async () => {
    const { container, rbac } = createRbacContainer()
    const auth = createAuth({ sub: 'user-split', orgId: ORG_A_ID })
    const request = requestSelecting(ORG_B_ID)

    const dispatcherContext = await resolveFeatureCheckContext({
      container,
      auth,
      request,
      requiredFeatures: [refundFeature],
    })
    await expect(rbac.userHasAllFeatures('user-split', [refundFeature], {
      tenantId: 'tenant-1',
      organizationId: dispatcherContext.organizationId,
    })).resolves.toBe(true)
    await expect(rbac.userHasAllFeatures('user-split', [refundFeature], {
      tenantId: 'tenant-1',
      organizationId: ORG_A_ID,
    })).resolves.toBe(false)

    const handlerOrganizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request })
    expect(handlerOrganizationId).toBe(ORG_B_ID)
    expect(handlerOrganizationId).not.toBe(auth.orgId)
  })
})

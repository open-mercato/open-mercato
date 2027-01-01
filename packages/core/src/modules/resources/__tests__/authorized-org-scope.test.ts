/** @jest-environment node */

const resolveOrganizationScopeForRequestMock = jest.fn()
const isSelectionRejectedByFeatureScopeMock = jest.fn(() => false)

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeForRequestMock(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => isSelectionRejectedByFeatureScopeMock(...args),
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { commandRegistry } from '@open-mercato/shared/lib/commands'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import {
  assertExplicitBodyScopeMatches,
  resolveAuthorizedCrudReadScope,
  resolveAuthorizedSingleOrgScope,
  resolveCommandOrganizationId,
  throwIfSelectionRejected,
} from '../lib/authorizedOrgScope'
import { attachResourceTypeCounts } from '../api/resourceTypeCounts'
import '../commands/tag-assignments'
import '../commands/comments'
import '../commands/activities'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '11111111-1111-4111-8111-999999999999'
const ORG_A = '22222222-2222-4222-8222-111111111111'
const ORG_B = '22222222-2222-4222-8222-222222222222'
const ORG_C = '22222222-2222-4222-8222-333333333333'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const RESOURCE_ID = '55555555-5555-4555-8555-555555555555'
const TAG_ID = '44444444-4444-4444-8444-444444444444'

const translate = (_key: string, fallback?: string) => fallback ?? _key

describe('resources authorized organization scope helpers', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    isSelectionRejectedByFeatureScopeMock.mockReturnValue(false)
  })

  describe('resolveAuthorizedSingleOrgScope', () => {
    it('throws 401 when auth is missing or incomplete', async () => {
      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A] },
          auth: null,
          translate,
        }),
      ).rejects.toMatchObject({ status: 401 })
    })

    it('throws 400 organization_scope_required for null or unresolved scope sentinel', async () => {
      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: null, selectedId: null, filterIds: null, allowedIds: null },
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
          translate,
        }),
      ).rejects.toMatchObject({
        status: 400,
        body: expect.objectContaining({ code: 'organization_scope_required' }),
      })
    })

    it('throws 422 organization_selection_invalid without Set-Cookie on POST and with Set-Cookie on GET', () => {
      const scope = {
        tenantId: TENANT_A,
        selectedId: null,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        selectionRejected: true,
      }

      let postError: unknown
      try {
        throwIfSelectionRejected(scope, new Request('http://localhost/test', { method: 'POST' }), translate)
      } catch (err) {
        postError = err
      }
      expect(postError).toBeInstanceOf(CrudHttpError)
      expect((postError as CrudHttpError).status).toBe(422)
      expect((postError as CrudHttpError).headers).toBeUndefined()

      let getError: unknown
      try {
        throwIfSelectionRejected(scope, new Request('http://localhost/test', { method: 'GET' }), translate)
      } catch (err) {
        getError = err
      }
      expect(getError).toBeInstanceOf(CrudHttpError)
      expect((getError as CrudHttpError).status).toBe(422)
      expect((getError as CrudHttpError).headers?.['set-cookie']).toContain('om_selected_org=;')
      expect((getError as CrudHttpError).headers?.['set-cookie']).toContain('Max-Age=0')
    })

    it('throws 403 when selectionRejected is caused by feature scope or empty allowedIds', async () => {
      const scope = {
        tenantId: TENANT_A,
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_B],
        selectionRejected: true,
      }
      isSelectionRejectedByFeatureScopeMock.mockReturnValueOnce(true)

      await expect(
        resolveAuthorizedSingleOrgScope({
          scope,
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
          request: new Request('http://localhost/test', { method: 'POST' }),
          translate,
        }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('throws 403 when scope is explicitly empty or selectedId is outside allowedIds', async () => {
      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_A, selectedId: null, filterIds: [], allowedIds: [] },
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
          translate,
        }),
      ).rejects.toMatchObject({ status: 403 })

      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_B] },
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
          translate,
        }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('throws 403 on cross-tenant scope mismatch for non-superadmin', async () => {
      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_B, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] },
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: false },
          translate,
        }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('throws 400 organization_scope_required for superadmin cross-tenant cookieless request', async () => {
      const container = {} as never
      await expect(
        resolveAuthorizedSingleOrgScope({
          container,
          scope: { tenantId: TENANT_B, selectedId: null, filterIds: null, allowedIds: null },
          auth: {
            sub: USER_ID,
            tenantId: TENANT_B,
            actorTenantId: TENANT_A,
            orgId: ORG_A,
            isSuperAdmin: true,
          },
          request: new Request('http://localhost/test', { method: 'POST' }),
          translate,
        }),
      ).rejects.toMatchObject({
        status: 400,
        body: expect.objectContaining({ code: 'organization_scope_required' }),
      })
      expect(resolveOrganizationScopeForRequestMock).not.toHaveBeenCalled()
    })

    it('throws 400 when superadmin home-org verification fails', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        tenantId: TENANT_A,
        selectedId: null,
        filterIds: [],
        allowedIds: null,
        selectionRejected: true,
      })

      await expect(
        resolveAuthorizedSingleOrgScope({
          container: {} as never,
          scope: { tenantId: TENANT_A, selectedId: null, filterIds: null, allowedIds: null },
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: true },
          request: new Request('http://localhost/test', { method: 'POST' }),
          translate,
        }),
      ).rejects.toMatchObject({
        status: 400,
        body: expect.objectContaining({ code: 'organization_scope_required' }),
      })
    })
  })

  describe('assertExplicitBodyScopeMatches', () => {
    const resolved = { tenantId: TENANT_A, organizationId: ORG_B }

    it('allows omitted or matching organizationId and tenantId', () => {
      expect(() => assertExplicitBodyScopeMatches({}, resolved, translate)).not.toThrow()
      expect(() =>
        assertExplicitBodyScopeMatches({ organizationId: ORG_B, tenantId: TENANT_A }, resolved, translate),
      ).not.toThrow()
    })

    it('throws 403 for mismatched organizationId, organization_id, tenantId, or tenant_id', () => {
      expect(() => assertExplicitBodyScopeMatches({ organizationId: ORG_A }, resolved, translate)).toThrow(
        expect.objectContaining({ status: 403 }),
      )
      expect(() => assertExplicitBodyScopeMatches({ organization_id: ORG_A }, resolved, translate)).toThrow(
        expect.objectContaining({ status: 403 }),
      )
      expect(() => assertExplicitBodyScopeMatches({ tenantId: TENANT_B }, resolved, translate)).toThrow(
        expect.objectContaining({ status: 403 }),
      )
      expect(() => assertExplicitBodyScopeMatches({ tenant_id: TENANT_B }, resolved, translate)).toThrow(
        expect.objectContaining({ status: 403 }),
      )
    })

    it('throws 400 for non-string organizationId or tenantId', () => {
      expect(() => assertExplicitBodyScopeMatches({ organizationId: 123 }, resolved, translate)).toThrow(
        expect.objectContaining({ status: 400 }),
      )
      expect(() => assertExplicitBodyScopeMatches({ tenantId: ['x'] }, resolved, translate)).toThrow(
        expect.objectContaining({ status: 400 }),
      )
    })
  })

  describe('resolveAuthorizedCrudReadScope & attachResourceTypeCounts', () => {
    it('fails closed on empty organizationIds, empty scope, or selectionRejected without running Kysely query', async () => {
      const getKysely = jest.fn()
      const container = { resolve: jest.fn(() => ({ getKysely })) }

      const emptyCases = [
        {
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
          organizationScope: { tenantId: TENANT_A, selectedId: null, filterIds: [], allowedIds: [] },
          organizationIds: [],
          selectedOrganizationId: null,
        },
        {
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
          organizationScope: {
            tenantId: TENANT_A,
            selectedId: null,
            filterIds: [ORG_B],
            allowedIds: [ORG_B],
            selectionRejected: true,
          },
          organizationIds: [ORG_B],
          selectedOrganizationId: null,
        },
        {
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
          organizationScope: null,
          organizationIds: [],
          selectedOrganizationId: null,
        },
      ]

      for (const scopeCase of emptyCases) {
        expect(resolveAuthorizedCrudReadScope(scopeCase as never)).toBeNull()
        const items: Array<Record<string, unknown>> = [{ id: 'type-1' }]
        await attachResourceTypeCounts(
          { items },
          {
            container: container as never,
            ...scopeCase,
            query: { withResourceCounts: 'true' },
          } as never,
        )
        expect(items[0].resourceCount).toBe(0)
      }

      expect(getKysely).not.toHaveBeenCalled()
    })

    it('intersects filterIds and allowedIds for multi-org reads without falling back to auth.orgId', () => {
      const readScope = resolveAuthorizedCrudReadScope({
        auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
        organizationScope: {
          tenantId: TENANT_A,
          selectedId: null,
          filterIds: [ORG_B, ORG_C],
          allowedIds: [ORG_B],
        },
        organizationIds: [ORG_B, ORG_C],
        selectedOrganizationId: null,
      } as never)

      expect(readScope).toEqual({
        tenantId: TENANT_A,
        organizationIds: [ORG_B],
      })
    })

    it('preserves unrestricted all-orgs reads', () => {
      const readScope = resolveAuthorizedCrudReadScope({
        auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: true },
        organizationScope: {
          tenantId: TENANT_A,
          selectedId: null,
          filterIds: null,
          allowedIds: null,
        },
        organizationIds: null,
        selectedOrganizationId: null,
      } as never)

      expect(readScope).toEqual({
        tenantId: TENANT_A,
        organizationIds: null,
      })
    })

    it('never falls back to auth.orgId in resolveCommandOrganizationId', () => {
      expect(
        resolveCommandOrganizationId({
          selectedOrganizationId: null,
          organizationScope: { tenantId: TENANT_A, selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B] },
        }),
      ).toBeNull()
      expect(
        resolveCommandOrganizationId({
          selectedOrganizationId: null,
          organizationScope: { tenantId: TENANT_A, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] },
        }),
      ).toBe(ORG_B)
    })
  })

  describe('command cross-organization guards', () => {
    it('rejects creating a resource comment for a resource in another organization', async () => {
      const em = {
        fork: jest.fn(),
        findOne: jest.fn(async () => ({
          id: RESOURCE_ID,
          tenantId: TENANT_A,
          organizationId: ORG_B,
        })),
        create: jest.fn(),
        persist: jest.fn(),
        flush: jest.fn(),
      }
      em.fork.mockReturnValue(em)

      const ctx: CommandRuntimeContext = {
        container: { resolve: jest.fn((name: string) => (name === 'em' ? em : {})) } as never,
        auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
        organizationScope: {
          tenantId: TENANT_A,
          selectedId: ORG_A,
          filterIds: [ORG_A],
          allowedIds: [ORG_A, ORG_B],
        },
        selectedOrganizationId: ORG_A,
        organizationIds: [ORG_A],
      }

      const handler = commandRegistry.get('resources.resource-comments.create')
      expect(handler).toBeDefined()

      await expect(
        handler!.execute(
          {
            tenantId: TENANT_A,
            organizationId: ORG_A,
            entityId: RESOURCE_ID,
            body: 'Cross-org comment attempt',
          },
          ctx,
        ),
      ).rejects.toMatchObject({ status: 403 })
      expect(em.create).not.toHaveBeenCalled()
    })

    it('rejects creating a resource activity for a resource in another organization', async () => {
      const em = {
        fork: jest.fn(),
        findOne: jest.fn(async () => ({
          id: RESOURCE_ID,
          tenantId: TENANT_A,
          organizationId: ORG_B,
        })),
        create: jest.fn(),
        persist: jest.fn(),
        flush: jest.fn(),
      }
      em.fork.mockReturnValue(em)

      const ctx: CommandRuntimeContext = {
        container: { resolve: jest.fn((name: string) => (name === 'em' ? em : {})) } as never,
        auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
        organizationScope: {
          tenantId: TENANT_A,
          selectedId: ORG_A,
          filterIds: [ORG_A],
          allowedIds: [ORG_A, ORG_B],
        },
        selectedOrganizationId: ORG_A,
        organizationIds: [ORG_A],
      }

      const handler = commandRegistry.get('resources.resource-activities.create')
      expect(handler).toBeDefined()

      await expect(
        handler!.execute(
          {
            tenantId: TENANT_A,
            organizationId: ORG_A,
            entityId: RESOURCE_ID,
            activityType: 'note',
          },
          ctx,
        ),
      ).rejects.toMatchObject({ status: 403 })
      expect(em.create).not.toHaveBeenCalled()
    })

    it('enforces organization scope on tag assignment undo and redo', async () => {
      const em = {
        fork: jest.fn(),
        nativeDelete: jest.fn(),
        findOne: jest.fn(),
      }
      em.fork.mockReturnValue(em)

      const ctx: CommandRuntimeContext = {
        container: { resolve: jest.fn((name: string) => (name === 'em' ? em : {})) } as never,
        auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
        organizationScope: {
          tenantId: TENANT_A,
          selectedId: ORG_A,
          filterIds: [ORG_A],
          allowedIds: [ORG_A],
        },
        selectedOrganizationId: ORG_A,
        organizationIds: [ORG_A],
      }

      const logEntry = {
        commandPayload: {
          undo: {
            before: {
              tagId: TAG_ID,
              resourceId: RESOURCE_ID,
              tenantId: TENANT_A,
              organizationId: ORG_B,
            },
          },
        },
      }

      const assignCmd = commandRegistry.get('resources.resourceTags.assign')
      const unassignCmd = commandRegistry.get('resources.resourceTags.unassign')

      await expect(assignCmd!.undo!({ input: {}, logEntry, ctx })).rejects.toMatchObject({ status: 403 })
      await expect(assignCmd!.redo!({ input: {}, logEntry, ctx })).rejects.toMatchObject({ status: 403 })
      await expect(unassignCmd!.undo!({ input: {}, logEntry, ctx })).rejects.toMatchObject({ status: 403 })
      expect(em.nativeDelete).not.toHaveBeenCalled()
      expect(em.findOne).not.toHaveBeenCalled()
    })
  })
})

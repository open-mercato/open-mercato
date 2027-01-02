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
import '../commands/tags'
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

    it('returns 400 organization_scope_required for tenant-less superadmin without scope.tenantId and succeeds when scope.tenantId is resolved', async () => {
      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: null, selectedId: null, filterIds: null, allowedIds: null },
          auth: { sub: USER_ID, tenantId: null, orgId: null, isSuperAdmin: true },
          translate,
        }),
      ).rejects.toMatchObject({
        status: 400,
        body: expect.objectContaining({ code: 'organization_scope_required' }),
      })

      const resolved = await resolveAuthorizedSingleOrgScope({
        scope: { tenantId: TENANT_B, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: null },
        auth: { sub: USER_ID, tenantId: null, orgId: null, isSuperAdmin: true },
        translate,
      })
      expect(resolved.tenantId).toBe(TENANT_B)
      expect(resolved.organizationId).toBe(ORG_B)
      expect(resolved.scopedAuth.tenantId).toBe(TENANT_B)
      expect(resolved.scopedAuth.orgId).toBe(ORG_B)
    })

    it('denies tenant-less non-superadmin with 403 even when scope.tenantId is populated', async () => {
      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A] },
          auth: { sub: USER_ID, tenantId: null, orgId: null, isSuperAdmin: false },
          translate,
        }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('respects request.cookies.get for superadmin __all__ selection', async () => {
      const reqWithCookies = Object.assign(new Request('http://localhost/test', { method: 'POST' }), {
        cookies: {
          get: (name: string) => (name === 'om_selected_org' ? { value: '__all__' } : undefined),
        },
      })

      await expect(
        resolveAuthorizedSingleOrgScope({
          container: {} as never,
          scope: { tenantId: TENANT_A, selectedId: null, filterIds: null, allowedIds: null },
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: true },
          request: reqWithCookies,
          translate,
        }),
      ).rejects.toMatchObject({
        status: 400,
        body: expect.objectContaining({ code: 'organization_scope_required' }),
      })
      expect(resolveOrganizationScopeForRequestMock).not.toHaveBeenCalled()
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

    it('allows omitted or matching organizationId and tenantId and trims padded matching values', () => {
      expect(() => assertExplicitBodyScopeMatches({}, resolved, translate)).not.toThrow()
      expect(() =>
        assertExplicitBodyScopeMatches({ organizationId: ORG_B, tenantId: TENANT_A }, resolved, translate),
      ).not.toThrow()
      const normalized = assertExplicitBodyScopeMatches(
        { organizationId: `  ${ORG_B}  `, tenantId: ` ${TENANT_A} ` },
        resolved,
        translate,
      ) as Record<string, unknown>
      expect(normalized.organizationId).toBe(ORG_B)
      expect(normalized.tenantId).toBe(TENANT_A)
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

    it('throws 400 for non-string or empty/whitespace organizationId or tenantId', () => {
      expect(() => assertExplicitBodyScopeMatches({ organizationId: 123 }, resolved, translate)).toThrow(
        expect.objectContaining({ status: 400 }),
      )
      expect(() => assertExplicitBodyScopeMatches({ organizationId: '   ' }, resolved, translate)).toThrow(
        expect.objectContaining({ status: 400 }),
      )
      expect(() => assertExplicitBodyScopeMatches({ tenantId: ['x'] }, resolved, translate)).toThrow(
        expect.objectContaining({ status: 400 }),
      )
      expect(() => assertExplicitBodyScopeMatches({ tenant_id: '' }, resolved, translate)).toThrow(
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

    it('fails closed in resolveAuthorizedCrudReadScope for tenant-less non-superadmin and conflicting null-scope selectedOrganizationId', () => {
      expect(
        resolveAuthorizedCrudReadScope({
          auth: { sub: USER_ID, tenantId: null, orgId: null, isSuperAdmin: false },
          organizationScope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A] },
          organizationIds: [ORG_A],
          selectedOrganizationId: ORG_A,
        } as never),
      ).toBeNull()

      expect(
        resolveAuthorizedCrudReadScope({
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
          organizationScope: null,
          organizationIds: [ORG_B],
          selectedOrganizationId: ORG_A,
        } as never),
      ).toBeNull()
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

    it('rejects reparenting a resource comment or activity onto a resource in another organization', async () => {
      const COMMENT_ID = '66666666-6666-4666-8666-111111111111'
      const ACTIVITY_ID = '66666666-6666-4666-8666-222222222222'
      const em = {
        fork: jest.fn(),
        findOne: jest.fn(async (_entity: unknown, where: { id?: string }) => {
          if (where.id === COMMENT_ID) {
            return { id: COMMENT_ID, tenantId: TENANT_A, organizationId: ORG_A, deletedAt: null }
          }
          if (where.id === ACTIVITY_ID) {
            return { id: ACTIVITY_ID, tenantId: TENANT_A, organizationId: ORG_A, deletedAt: null }
          }
          if (where.id === RESOURCE_ID) {
            return { id: RESOURCE_ID, tenantId: TENANT_A, organizationId: ORG_B }
          }
          return null
        }),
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

      const updateComment = commandRegistry.get('resources.resource-comments.update')
      const updateActivity = commandRegistry.get('resources.resource-activities.update')

      await expect(
        updateComment!.execute({ id: COMMENT_ID, entityId: RESOURCE_ID }, ctx),
      ).rejects.toMatchObject({ status: 403 })
      await expect(
        updateActivity!.execute({ id: ACTIVITY_ID, entityId: RESOURCE_ID }, ctx),
      ).rejects.toMatchObject({ status: 403 })
      expect(em.flush).not.toHaveBeenCalled()
    })

    it('attributes deleted tag audit logs to the deleted tag scope and scopes assignment cleanup', async () => {
      const tagEntity = { id: TAG_ID, tenantId: TENANT_A, organizationId: ORG_B }
      const nativeDelete = jest.fn(async () => 1)
      const remove = jest.fn()
      const flush = jest.fn(async () => undefined)
      const begin = jest.fn(async () => undefined)
      const commit = jest.fn(async () => undefined)
      const rollback = jest.fn(async () => undefined)
      const em = {
        fork: jest.fn(),
        findOne: jest.fn(async () => tagEntity),
        nativeDelete,
        remove,
        flush,
        begin,
        commit,
        rollback,
      }
      em.fork.mockReturnValue(em)

      const ctx: CommandRuntimeContext = {
        container: { resolve: jest.fn((name: string) => (name === 'em' ? em : {})) } as never,
        auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
        organizationScope: {
          tenantId: TENANT_A,
          selectedId: null,
          filterIds: [ORG_A, ORG_B],
          allowedIds: [ORG_A, ORG_B],
        },
        selectedOrganizationId: null,
        organizationIds: [ORG_A, ORG_B],
      }

      const deleteTag = commandRegistry.get('resources.resourceTags.delete')
      const result = await deleteTag!.execute({ id: TAG_ID }, ctx)
      expect(nativeDelete).toHaveBeenCalledWith(expect.anything(), {
        tag: TAG_ID,
        tenantId: TENANT_A,
        organizationId: ORG_B,
      })

      const log = await deleteTag!.buildLog!({ input: { id: TAG_ID }, result, ctx, snapshots: {} })
      expect(log?.tenantId).toBe(TENANT_A)
      expect(log?.organizationId).toBe(ORG_B)
    })
  })
})

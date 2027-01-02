import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE } from '@open-mercato/shared/lib/auth/organizationScope'
import { Dictionary } from '@open-mercato/core/modules/dictionaries/data/entities'
import { ensureSalesDictionary } from '../../lib/dictionaries'

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn(() => ({})),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))
jest.mock('../../lib/dictionaries', () => {
  const actual = jest.requireActual('../../lib/dictionaries')
  return {
    ...actual,
    ensureSalesDictionary: jest.fn(),
  }
})

import '../adjustment-kinds/route'

const config = jest.mocked(makeCrudRoute).mock.calls[0][0]
const buildFilters = config.list!.buildFilters!
const createMapInput = config.actions!.create!.mapInput!
const updateMapInput = config.actions!.update!.mapInput!
const deleteMapInput = config.actions!.delete!.mapInput!

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const FOREIGN_TENANT_ID = '99999999-9999-4999-8999-999999999999'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const ORG_C = '44444444-4444-4444-8444-444444444444'
const DICT_B_ID = '55555555-5555-4555-8555-555555555555'
const DICT_C_ID = '66666666-6666-4666-8666-666666666666'
const ENTRY_ID = '77777777-7777-4777-8777-777777777777'

type BuildCtxOptions = {
  auth?: Record<string, unknown> | null
  selectedOrganizationId?: string | null
  organizationScope?: {
    selectedId: string | null
    filterIds: string[] | null
    allowedIds: string[] | null
    tenantId: string | null
    selectionRejected?: boolean
  } | null
  existingDictionaries?: Array<{ id: string; organizationId: string }>
}

function buildCtx(options: BuildCtxOptions = {}) {
  const find = jest.fn(async () => options.existingDictionaries ?? [])
  const findOne = jest.fn(async () => {
    throw new Error('Unexpected unscoped em.findOne fallback')
  })
  const em = { find, findOne }
  const auth = options.auth === undefined
    ? { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A }
    : options.auth
  const ctx = {
    auth,
    selectedOrganizationId: options.selectedOrganizationId === undefined ? null : options.selectedOrganizationId,
    organizationScope: options.organizationScope === undefined
      ? {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [ORG_B],
          allowedIds: [ORG_B],
        }
      : options.organizationScope,
    container: {
      resolve: (name: string) => (name === 'em' ? em : {}),
    },
  } as unknown as CrudCtx

  return { ctx, em, find, findOne }
}

describe('sales adjustment-kinds authorized organization scope', () => {
  beforeEach(() => {
    jest.mocked(ensureSalesDictionary).mockReset()
  })

  describe('GET buildFilters (resolveDictionaryContext)', () => {
    it('rejects unauthenticated requests with 401 and tenant-less sessions with 400', async () => {
      const { ctx } = buildCtx({ auth: null })
      await expect(buildFilters({ page: 1, pageSize: 50 }, ctx)).rejects.toMatchObject({ status: 401 })

      const { ctx: noTenantCtx } = buildCtx({ auth: { sub: 'user-1', tenantId: null, orgId: ORG_A } })
      await expect(buildFilters({ page: 1, pageSize: 50 }, noTenantCtx)).rejects.toMatchObject({ status: 400 })
    })

    it('rejects mismatched or missing scope.tenantId with 403 for non-superadmins', async () => {
      const { ctx: mismatchedCtx, find } = buildCtx({
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_B },
        selectedOrganizationId: ORG_B,
        organizationScope: {
          tenantId: FOREIGN_TENANT_ID,
          selectedId: ORG_B,
          filterIds: [ORG_B],
          allowedIds: [ORG_B],
        },
      })
      await expect(buildFilters({ page: 1, pageSize: 50 }, mismatchedCtx)).rejects.toMatchObject({ status: 403 })
      expect(find).not.toHaveBeenCalled()

      const { ctx: nullScopeTenantCtx, find: findNullTenant } = buildCtx({
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_B },
        selectedOrganizationId: ORG_B,
        organizationScope: {
          tenantId: null,
          selectedId: ORG_B,
          filterIds: [ORG_B],
          allowedIds: [ORG_B],
        },
      })
      await expect(buildFilters({ page: 1, pageSize: 50 }, nullScopeTenantCtx)).rejects.toMatchObject({ status: 403 })
      expect(findNullTenant).not.toHaveBeenCalled()
    })

    it('never reads or creates home org A dictionary when authorized scope is restricted to org B', async () => {
      const { ctx, find, findOne } = buildCtx({
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A },
        selectedOrganizationId: null,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [ORG_B],
          allowedIds: [ORG_B],
        },
        existingDictionaries: [{ id: DICT_B_ID, organizationId: ORG_B }],
      })

      const filters = await buildFilters({ page: 1, pageSize: 50 }, ctx)

      expect(filters).toEqual({ dictionary_id: DICT_B_ID })
      expect(find).toHaveBeenCalledWith(
        Dictionary,
        {
          tenantId: TENANT_ID,
          key: 'sales.adjustment_kind',
          organizationId: { $in: [ORG_B] },
          deletedAt: null,
        },
        {},
      )
      expect(findOne).not.toHaveBeenCalled()
      expect(ensureSalesDictionary).not.toHaveBeenCalled()
    })

    it('creates dictionary only in authorized org B when org B does not have one yet', async () => {
      jest.mocked(ensureSalesDictionary).mockResolvedValueOnce({
        id: DICT_B_ID,
        organizationId: ORG_B,
      } as never)
      const { ctx, find, findOne } = buildCtx({
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A },
        selectedOrganizationId: null,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [ORG_B],
          allowedIds: [ORG_B],
        },
        existingDictionaries: [],
      })

      const filters = await buildFilters({ page: 1, pageSize: 50 }, ctx)

      expect(filters).toEqual({ dictionary_id: DICT_B_ID })
      expect(find).toHaveBeenCalledTimes(1)
      expect(ensureSalesDictionary).toHaveBeenCalledTimes(1)
      expect(ensureSalesDictionary).toHaveBeenCalledWith({
        em: expect.anything(),
        tenantId: TENANT_ID,
        organizationId: ORG_B,
        kind: 'adjustment-kind',
      })
      expect(findOne).not.toHaveBeenCalled()
    })

    it('reuses an existing dictionary among authorized organizations before creating a new one', async () => {
      const { ctx, find } = buildCtx({
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A },
        selectedOrganizationId: null,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [ORG_B, ORG_C],
          allowedIds: [ORG_B, ORG_C],
        },
        existingDictionaries: [{ id: DICT_C_ID, organizationId: ORG_C }],
      })

      const filters = await buildFilters({ page: 1, pageSize: 50 }, ctx)

      expect(filters).toEqual({ dictionary_id: DICT_C_ID })
      expect(find).toHaveBeenCalledWith(
        Dictionary,
        {
          tenantId: TENANT_ID,
          key: 'sales.adjustment_kind',
          organizationId: { $in: [ORG_B, ORG_C] },
          deletedAt: null,
        },
        {},
      )
      expect(ensureSalesDictionary).not.toHaveBeenCalled()
    })

    it('narrows lookup to explicit authorized selectedOrganizationId', async () => {
      const { ctx, find } = buildCtx({
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A },
        selectedOrganizationId: ORG_B,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: ORG_B,
          filterIds: [ORG_B, ORG_C],
          allowedIds: [ORG_B, ORG_C],
        },
        existingDictionaries: [{ id: DICT_B_ID, organizationId: ORG_B }],
      })

      const filters = await buildFilters({ page: 1, pageSize: 50 }, ctx)

      expect(filters).toEqual({ dictionary_id: DICT_B_ID })
      expect(find).toHaveBeenCalledWith(
        Dictionary,
        {
          tenantId: TENANT_ID,
          key: 'sales.adjustment_kind',
          organizationId: { $in: [ORG_B] },
          deletedAt: null,
        },
        {},
      )
    })

    it.each([
      ['empty filterIds and allowedIds', { tenantId: TENANT_ID, selectedId: null, filterIds: [], allowedIds: [] }],
      ['empty filterIds', { tenantId: TENANT_ID, selectedId: null, filterIds: [], allowedIds: [ORG_B] }],
      ['empty allowedIds', { tenantId: TENANT_ID, selectedId: null, filterIds: [ORG_B], allowedIds: [] }],
      ['selectionRejected', { tenantId: TENANT_ID, selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B], selectionRejected: true }],
      ['disjoint filterIds and allowedIds', { tenantId: TENANT_ID, selectedId: null, filterIds: [ORG_C], allowedIds: [ORG_B] }],
      ['unauthorized selectedId', { tenantId: TENANT_ID, selectedId: ORG_A, filterIds: [ORG_B], allowedIds: [ORG_B] }],
    ])('fails closed with 403 for %s without touching DB', async (_label, organizationScope) => {
      const { ctx, find, findOne } = buildCtx({
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A },
        selectedOrganizationId: null,
        organizationScope,
      })

      await expect(buildFilters({ page: 1, pageSize: 50 }, ctx)).rejects.toMatchObject({ status: 403 })
      expect(find).not.toHaveBeenCalled()
      expect(findOne).not.toHaveBeenCalled()
      expect(ensureSalesDictionary).not.toHaveBeenCalled()
    })

    it('fails closed with 403 when ctx.selectedOrganizationId is outside authorized scope', async () => {
      const { ctx, find, findOne } = buildCtx({
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A },
        selectedOrganizationId: ORG_A,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [ORG_B],
          allowedIds: [ORG_B],
        },
      })

      await expect(buildFilters({ page: 1, pageSize: 50 }, ctx)).rejects.toMatchObject({ status: 403 })
      expect(find).not.toHaveBeenCalled()
      expect(findOne).not.toHaveBeenCalled()
      expect(ensureSalesDictionary).not.toHaveBeenCalled()
    })

    it('fails closed with 400 and never falls back to tenant-wide Dictionary when unrestricted scope has no org', async () => {
      const { ctx, find, findOne } = buildCtx({
        auth: { sub: 'super-1', tenantId: FOREIGN_TENANT_ID, orgId: null, actorTenantId: TENANT_ID, actorOrgId: ORG_A, isSuperAdmin: true },
        selectedOrganizationId: null,
        organizationScope: {
          tenantId: FOREIGN_TENANT_ID,
          selectedId: null,
          filterIds: null,
          allowedIds: null,
        },
      })

      await expect(buildFilters({ page: 1, pageSize: 50 }, ctx)).rejects.toMatchObject({
        status: 400,
        body: { code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE },
      })
      expect(find).not.toHaveBeenCalled()
      expect(findOne).not.toHaveBeenCalled()
      expect(ensureSalesDictionary).not.toHaveBeenCalled()
    })

    it('resolves same-tenant actorOrgId for unrestricted All Organizations scope', async () => {
      const { ctx, find } = buildCtx({
        auth: { sub: 'super-1', tenantId: TENANT_ID, orgId: null, actorTenantId: TENANT_ID, actorOrgId: ORG_B, isSuperAdmin: true },
        selectedOrganizationId: null,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: null,
          allowedIds: null,
        },
        existingDictionaries: [{ id: DICT_B_ID, organizationId: ORG_B }],
      })

      const filters = await buildFilters({ page: 1, pageSize: 50 }, ctx)

      expect(filters).toEqual({ dictionary_id: DICT_B_ID })
      expect(find).toHaveBeenCalledWith(
        Dictionary,
        {
          tenantId: TENANT_ID,
          key: 'sales.adjustment_kind',
          organizationId: { $in: [ORG_B] },
          deletedAt: null,
        },
        {},
      )
    })
  })

  describe('POST / PUT / DELETE mapInput organization scope enforcement', () => {
    it('denies POST targeting unauthorized org A explicitly or via home-org fallback', async () => {
      const { ctx } = buildCtx({
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A },
        selectedOrganizationId: null,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [ORG_B],
          allowedIds: [ORG_B],
        },
      })

      await expect(
        createMapInput({
          raw: { value: 'fee', label: 'Fee', organizationId: ORG_A },
          ctx,
        } as never),
      ).rejects.toMatchObject({ status: 403 })

      await expect(
        createMapInput({
          raw: { value: 'fee', label: 'Fee' },
          ctx,
        } as never),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('returns 400 on POST when no organization is selected and auth.orgId is null', async () => {
      const { ctx } = buildCtx({
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: null },
        selectedOrganizationId: null,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [ORG_B],
          allowedIds: [ORG_B],
        },
      })

      await expect(
        createMapInput({
          raw: { value: 'fee', label: 'Fee' },
          ctx,
        } as never),
      ).rejects.toMatchObject({ status: 400 })
    })

    it('allows POST targeting authorized org B via selected org or explicit payload', async () => {
      const { ctx: selectedCtx } = buildCtx({
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A },
        selectedOrganizationId: ORG_B,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: ORG_B,
          filterIds: [ORG_B],
          allowedIds: [ORG_B],
        },
      })

      const createdFromSelection = await createMapInput({
        raw: { value: 'fee', label: 'Fee' },
        ctx: selectedCtx,
      } as never)
      expect(createdFromSelection).toMatchObject({
        tenantId: TENANT_ID,
        organizationId: ORG_B,
        value: 'fee',
        label: 'Fee',
      })

      const { ctx: explicitCtx } = buildCtx({
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: null },
        selectedOrganizationId: null,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [ORG_B],
          allowedIds: [ORG_B],
        },
      })

      const createdFromPayload = await createMapInput({
        raw: { value: 'fee', label: 'Fee', organizationId: ORG_B },
        ctx: explicitCtx,
      } as never)
      expect(createdFromPayload).toMatchObject({
        tenantId: TENANT_ID,
        organizationId: ORG_B,
        value: 'fee',
        label: 'Fee',
      })
    })

    it('denies PUT with unauthorized org A, empty scope, or selectionRejected while allowing org B', async () => {
      const { ctx: homeFallbackCtx } = buildCtx({
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A },
        selectedOrganizationId: null,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [ORG_B],
          allowedIds: [ORG_B],
        },
      })

      await expect(
        updateMapInput({
          raw: { id: ENTRY_ID, label: 'Tampered' },
          ctx: homeFallbackCtx,
        } as never),
      ).rejects.toMatchObject({ status: 403 })

      await expect(
        updateMapInput({
          raw: { id: ENTRY_ID, label: 'Tampered', organizationId: ORG_A },
          ctx: homeFallbackCtx,
        } as never),
      ).rejects.toMatchObject({ status: 403 })

      const { ctx: emptyScopeCtx } = buildCtx({
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A },
        selectedOrganizationId: null,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [],
          allowedIds: [],
        },
      })
      await expect(
        updateMapInput({
          raw: { id: ENTRY_ID, label: 'Tampered', organizationId: ORG_B },
          ctx: emptyScopeCtx,
        } as never),
      ).rejects.toMatchObject({ status: 403 })

      const { ctx: allowedCtx } = buildCtx({
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A },
        selectedOrganizationId: ORG_B,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: ORG_B,
          filterIds: [ORG_B],
          allowedIds: [ORG_B],
        },
      })
      const updated = await updateMapInput({
        raw: { id: ENTRY_ID, label: 'Updated' },
        ctx: allowedCtx,
      } as never)
      expect(updated).toMatchObject({
        id: ENTRY_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_B,
        label: 'Updated',
      })
    })

    it('denies DELETE on empty scope or selectionRejected and allows authorized scope', async () => {
      const { ctx: emptyScopeCtx } = buildCtx({
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A },
        selectedOrganizationId: null,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [],
          allowedIds: [],
        },
      })
      await expect(
        deleteMapInput({
          parsed: { query: { id: ENTRY_ID } },
          ctx: emptyScopeCtx,
        } as never),
      ).rejects.toMatchObject({ status: 403 })

      const { ctx: rejectedCtx } = buildCtx({
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A },
        selectedOrganizationId: null,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [ORG_B],
          allowedIds: [ORG_B],
          selectionRejected: true,
        },
      })
      await expect(
        deleteMapInput({
          parsed: { query: { id: ENTRY_ID } },
          ctx: rejectedCtx,
        } as never),
      ).rejects.toMatchObject({ status: 403 })

      const { ctx: unauthorizedSelectedCtx } = buildCtx({
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A },
        selectedOrganizationId: ORG_A,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [ORG_B],
          allowedIds: [ORG_B],
        },
      })
      await expect(
        deleteMapInput({
          parsed: { query: { id: ENTRY_ID } },
          ctx: unauthorizedSelectedCtx,
        } as never),
      ).rejects.toMatchObject({ status: 403 })

      const { ctx: disjointCtx } = buildCtx({
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A },
        selectedOrganizationId: null,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [ORG_C],
          allowedIds: [ORG_B],
        },
      })
      await expect(
        createMapInput({
          raw: { value: 'fee', label: 'Fee', organizationId: ORG_B },
          ctx: disjointCtx,
        } as never),
      ).rejects.toMatchObject({ status: 403 })

      const { ctx: allowedCtx } = buildCtx({
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A },
        selectedOrganizationId: ORG_B,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: ORG_B,
          filterIds: [ORG_B],
          allowedIds: [ORG_B],
        },
      })
      const deleted = await deleteMapInput({
        parsed: { query: { id: ENTRY_ID } },
        ctx: allowedCtx,
      } as never)
      expect(deleted).toEqual({ id: ENTRY_ID })
    })
  })
})

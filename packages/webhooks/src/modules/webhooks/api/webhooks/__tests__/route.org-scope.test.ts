/** @jest-environment node */

import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE } from '@open-mercato/shared/lib/auth/organizationScope'
import { webhookCreateSchema, type WebhookCreateInput } from '../../../data/validators'

type MapToEntity = (input: WebhookCreateInput, ctx: Record<string, unknown>) => Record<string, unknown>
type CapturedHooks = {
  beforeList?: (query: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<void>
  beforeCreate?: (input: WebhookCreateInput, ctx: Record<string, unknown>) => Promise<WebhookCreateInput>
  beforeUpdate?: (input: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<Record<string, unknown>>
  beforeDelete?: (id: string, ctx: Record<string, unknown>) => Promise<void>
}

const captured: {
  mapToEntity?: MapToEntity
  hooks?: CapturedHooks
} = {}

const mockFindOneWithDecryption = jest.fn()
const mockUserHasAllFeatures = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn(() => false)

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn((options: {
    create?: { mapToEntity?: MapToEntity }
    hooks?: CapturedHooks
  }) => {
    captured.mapToEntity = options.create?.mapToEntity
    captured.hooks = options.hooks
    return { metadata: {}, GET: jest.fn(), POST: jest.fn(), PUT: jest.fn(), DELETE: jest.fn() }
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (_key: string, fallback?: string) => fallback ?? '' })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => mockIsSelectionRejectedByFeatureScope(...args),
  resolveOrganizationScopeForRequest: jest.fn(),
}))

import '../route'

const VALID_ID = '123e4567-e89b-12d3-a456-426614174088'
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const HOME_ORG_ID = '22222222-2222-4222-8222-222222222222'
const TARGET_ORG_ID = '33333333-3333-4333-8333-333333333333'

function makeQueryBuilder(items: unknown[] = []) {
  return {
    where: jest.fn(),
    andWhere: jest.fn(),
    select: jest.fn(),
    orderBy: jest.fn(),
    limit: jest.fn().mockReturnThis(),
    offset: jest.fn(),
    getResultAndCount: jest.fn(async () => [items, items.length]),
  }
}

function makeCreateInput(): WebhookCreateInput {
  return webhookCreateSchema.parse({
    name: 'Scoped Webhook',
    url: 'https://example.com/hook',
    subscribedEvents: ['catalog.product.created'],
  })
}

describe('webhooks CRUD route authorized organization scope (GHSA-gc7f-6wj9-chc2)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockUserHasAllFeatures.mockResolvedValue(false)
  })

  describe('POST /api/webhooks (beforeCreate + mapToEntity)', () => {
    it('persists webhook in authorized selected organization B even when raw auth.orgId is home org A', async () => {
      const input = makeCreateInput()
      const ctx: Record<string, unknown> = {
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID },
        selectedOrganizationId: TARGET_ORG_ID,
        organizationIds: [TARGET_ORG_ID],
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: TARGET_ORG_ID,
          filterIds: [TARGET_ORG_ID],
          allowedIds: [TARGET_ORG_ID],
        },
        container: {
          resolve: (token: string) => (token === 'rbacService' ? { userHasAllFeatures: mockUserHasAllFeatures } : null),
        },
      }

      await captured.hooks?.beforeCreate?.(input, ctx)
      const entity = captured.mapToEntity?.(input, ctx)

      expect(entity?.organizationId).toBe(TARGET_ORG_ID)
      expect(entity?.organizationId).not.toBe(HOME_ORG_ID)
      expect(entity?.tenantId).toBe(TENANT_ID)
      expect(mockUserHasAllFeatures).toHaveBeenCalledWith('user-1', ['webhooks.secrets'], {
        tenantId: TENANT_ID,
        organizationId: TARGET_ORG_ID,
      })
    })

    it('succeeds even when auth.orgId is null as long as organizationScope.selectedId is authorized', async () => {
      const input = makeCreateInput()
      const ctx: Record<string, unknown> = {
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: null },
        selectedOrganizationId: TARGET_ORG_ID,
        organizationIds: [TARGET_ORG_ID],
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: TARGET_ORG_ID,
          filterIds: [TARGET_ORG_ID],
          allowedIds: [TARGET_ORG_ID],
        },
        container: {
          resolve: (token: string) => (token === 'rbacService' ? { userHasAllFeatures: mockUserHasAllFeatures } : null),
        },
      }

      await captured.hooks?.beforeCreate?.(input, ctx)
      const entity = captured.mapToEntity?.(input, ctx)

      expect(entity?.organizationId).toBe(TARGET_ORG_ID)
    })

    it('fails closed with 403 when organizationScope is absent instead of falling back to auth.orgId', async () => {
      const input = makeCreateInput()
      const ctx: Record<string, unknown> = {
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID },
        organizationScope: null,
        container: {
          resolve: (token: string) => (token === 'rbacService' ? { userHasAllFeatures: mockUserHasAllFeatures } : null),
        },
      }

      const thrown = await captured.hooks?.beforeCreate?.(input, ctx).catch((err: unknown) => err)

      expect(thrown).toBeInstanceOf(Response)
      expect((thrown as Response).status).toBe(403)
      expect(mockUserHasAllFeatures).not.toHaveBeenCalled()
    })

    it('fails closed with 400 organization_scope_required when no single authorized org is selected (e.g. __all__)', async () => {
      const input = makeCreateInput()
      const ctx: Record<string, unknown> = {
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID },
        selectedOrganizationId: null,
        organizationIds: [TARGET_ORG_ID],
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [TARGET_ORG_ID],
          allowedIds: [TARGET_ORG_ID],
        },
        container: {
          resolve: (token: string) => (token === 'rbacService' ? { userHasAllFeatures: mockUserHasAllFeatures } : null),
        },
      }

      const thrown = await captured.hooks?.beforeCreate?.(input, ctx).catch((err: unknown) => err)

      expect(thrown).toBeInstanceOf(Response)
      expect((thrown as Response).status).toBe(400)
      await expect((thrown as Response).json()).resolves.toMatchObject({
        code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
      })
      expect(mockUserHasAllFeatures).not.toHaveBeenCalled()
    })

    it('fails closed with 403 when organizationScope is explicitly empty', async () => {
      const input = makeCreateInput()
      const ctx: Record<string, unknown> = {
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID },
        selectedOrganizationId: null,
        organizationIds: [],
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [],
          allowedIds: [],
        },
        container: {
          resolve: (token: string) => (token === 'rbacService' ? { userHasAllFeatures: mockUserHasAllFeatures } : null),
        },
      }

      const thrown = await captured.hooks?.beforeCreate?.(input, ctx).catch((err: unknown) => err)

      expect(thrown).toBeInstanceOf(Response)
      expect((thrown as Response).status).toBe(403)
      expect(mockUserHasAllFeatures).not.toHaveBeenCalled()
    })

    it('fails closed with 422 without clearing cookie when selectionRejected is true', async () => {
      const input = makeCreateInput()
      const ctx: Record<string, unknown> = {
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID },
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: HOME_ORG_ID,
          filterIds: [HOME_ORG_ID],
          allowedIds: null,
          selectionRejected: true,
        },
        container: {
          resolve: (token: string) => (token === 'rbacService' ? { userHasAllFeatures: mockUserHasAllFeatures } : null),
        },
      }

      const thrown = await captured.hooks?.beforeCreate?.(input, ctx).catch((err: unknown) => err)

      expect(thrown).toBeInstanceOf(Response)
      const response = thrown as Response
      expect(response.status).toBe(422)
      expect(response.headers.get('set-cookie')).toBeNull()
      await expect(response.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    })

    it('mapToEntity fails closed when called without an authorized organizationScope even if auth.orgId is present', () => {
      const input = makeCreateInput()
      const ctx: Record<string, unknown> = {
        __webhookSecret: 'whsec_testsecret',
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID },
        organizationScope: null,
      }

      let caught: unknown
      try {
        captured.mapToEntity?.(input, ctx)
      } catch (err) {
        caught = err
      }

      expect(isCrudHttpError(caught)).toBe(true)
      expect((caught as { status: number }).status).toBe(403)
    })
  })

  describe('GET /api/webhooks (beforeList)', () => {
    it('fails closed returning empty list without querying DB when organizationScope is absent', async () => {
      const qb = makeQueryBuilder()
      const resolve = jest.fn(() => ({ createQueryBuilder: () => qb }))

      const thrown = await captured.hooks?.beforeList?.({ page: '1', pageSize: '20' }, {
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID },
        organizationScope: null,
        container: { resolve },
      }).catch((err: unknown) => err)

      expect(thrown).toBeInstanceOf(Response)
      expect((thrown as Response).status).toBe(200)
      await expect((thrown as Response).json()).resolves.toEqual({
        items: [],
        total: 0,
        page: 1,
        pageSize: 20,
        totalPages: 0,
      })
      expect(resolve).not.toHaveBeenCalled()
    })

    it('returns 422 and expires om_selected_org cookie when selectionRejected is true', async () => {
      const resolve = jest.fn()

      const thrown = await captured.hooks?.beforeList?.({ page: '1', pageSize: '20' }, {
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID },
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: HOME_ORG_ID,
          filterIds: [HOME_ORG_ID],
          allowedIds: null,
          selectionRejected: true,
        },
        container: { resolve },
      }).catch((err: unknown) => err)

      expect(thrown).toBeInstanceOf(Response)
      const response = thrown as Response
      expect(response.status).toBe(422)
      expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
      expect(response.headers.get('set-cookie')).toContain('Max-Age=0')
      expect(resolve).not.toHaveBeenCalled()
    })

    it('returns 403 when selectionRejected was caused by feature scope', async () => {
      mockIsSelectionRejectedByFeatureScope.mockReturnValue(true)
      const resolve = jest.fn()

      const thrown = await captured.hooks?.beforeList?.({ page: '1', pageSize: '20' }, {
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID },
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [],
          allowedIds: [TARGET_ORG_ID],
          selectionRejected: true,
        },
        container: { resolve },
      }).catch((err: unknown) => err)

      expect(thrown).toBeInstanceOf(Response)
      expect((thrown as Response).status).toBe(403)
      expect(resolve).not.toHaveBeenCalled()
    })
  })

  describe('DELETE /api/webhooks (beforeDelete)', () => {
    it('fails closed returning 404 without querying DB when organizationScope is absent', async () => {
      const resolve = jest.fn()

      const thrown = await captured.hooks?.beforeDelete?.(VALID_ID, {
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID },
        organizationScope: null,
        container: { resolve },
      }).catch((err: unknown) => err)

      expect(thrown).toBeInstanceOf(Response)
      expect((thrown as Response).status).toBe(404)
      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
      expect(resolve).not.toHaveBeenCalled()
    })

    it('scopes lookup to authorized selected org B instead of raw home org A', async () => {
      const em = { findOne: jest.fn() }
      mockFindOneWithDecryption.mockResolvedValueOnce({ id: VALID_ID, organizationId: TARGET_ORG_ID })

      await captured.hooks?.beforeDelete?.(VALID_ID, {
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID },
        organizationIds: [TARGET_ORG_ID],
        selectedOrganizationId: TARGET_ORG_ID,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: TARGET_ORG_ID,
          filterIds: [TARGET_ORG_ID],
          allowedIds: [TARGET_ORG_ID],
        },
        container: { resolve: () => em },
      })

      expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
        em,
        expect.anything(),
        { id: VALID_ID, deletedAt: null, tenantId: TENANT_ID, organizationId: { $in: [TARGET_ORG_ID] } },
        {},
        { tenantId: TENANT_ID, organizationId: TARGET_ORG_ID },
      )
    })

    it('returns 422 without clearing cookie when selectionRejected is true', async () => {
      const resolve = jest.fn()

      const thrown = await captured.hooks?.beforeDelete?.(VALID_ID, {
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID },
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: HOME_ORG_ID,
          filterIds: [HOME_ORG_ID],
          allowedIds: null,
          selectionRejected: true,
        },
        container: { resolve },
      }).catch((err: unknown) => err)

      expect(thrown).toBeInstanceOf(Response)
      const response = thrown as Response
      expect(response.status).toBe(422)
      expect(response.headers.get('set-cookie')).toBeNull()
      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
      expect(resolve).not.toHaveBeenCalled()
    })

    it('fails fast with 400 organization_scope_required before DB lookup when selectedOrganizationId is null', async () => {
      const resolve = jest.fn()

      const thrown = await captured.hooks?.beforeDelete?.(VALID_ID, {
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID },
        organizationIds: [TARGET_ORG_ID],
        selectedOrganizationId: null,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [TARGET_ORG_ID],
          allowedIds: [TARGET_ORG_ID],
        },
        container: { resolve },
      }).catch((err: unknown) => err)

      expect(thrown).toBeInstanceOf(Response)
      const response = thrown as Response
      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toMatchObject({
        code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
      })
      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
      expect(resolve).not.toHaveBeenCalled()
    })
  })

  describe('PUT /api/webhooks (beforeUpdate) and tenant mismatch defense-in-depth', () => {
    it('beforeUpdate fails closed with 403 when organizationScope is absent', async () => {
      const thrown = await captured.hooks?.beforeUpdate?.({ id: VALID_ID, name: 'Updated' }, {
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID },
        organizationScope: null,
        container: { resolve: jest.fn() },
      }).catch((err: unknown) => err)

      expect(thrown).toBeInstanceOf(Response)
      expect((thrown as Response).status).toBe(403)
    })

    it('beforeUpdate fails closed with 400 organization_scope_required when no single org is selected', async () => {
      const thrown = await captured.hooks?.beforeUpdate?.({ id: VALID_ID, name: 'Updated' }, {
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID },
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [TARGET_ORG_ID],
          allowedIds: [TARGET_ORG_ID],
        },
        container: { resolve: jest.fn() },
      }).catch((err: unknown) => err)

      expect(thrown).toBeInstanceOf(Response)
      expect((thrown as Response).status).toBe(400)
      await expect((thrown as Response).json()).resolves.toMatchObject({
        code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
      })
    })

    it('rejects non-superadmin requests when organizationScope.tenantId mismatches auth.tenantId', async () => {
      const mismatchedScope = {
        tenantId: '99999999-9999-4999-8999-999999999999',
        selectedId: TARGET_ORG_ID,
        filterIds: [TARGET_ORG_ID],
        allowedIds: [TARGET_ORG_ID],
      }
      const baseCtx = {
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID },
        organizationScope: mismatchedScope,
        container: { resolve: jest.fn() },
      }

      const listThrown = await captured.hooks?.beforeList?.({ page: '1', pageSize: '20' }, baseCtx).catch((err: unknown) => err)
      const createThrown = await captured.hooks?.beforeCreate?.(makeCreateInput(), baseCtx).catch((err: unknown) => err)
      const updateThrown = await captured.hooks?.beforeUpdate?.({ id: VALID_ID }, baseCtx).catch((err: unknown) => err)
      const deleteThrown = await captured.hooks?.beforeDelete?.(VALID_ID, baseCtx).catch((err: unknown) => err)

      expect((listThrown as Response).status).toBe(403)
      expect((createThrown as Response).status).toBe(403)
      expect((updateThrown as Response).status).toBe(403)
      expect((deleteThrown as Response).status).toBe(403)
    })
  })
})

/** @jest-environment node */
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'

const mockEm = {
  fork: jest.fn(() => mockEm),
  find: jest.fn(),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => (token === 'em' ? mockEm : null),
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
  isSelectionRejectedByFeatureScope: jest.fn(() => false),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { enrichReturnListResponse } from '../route'
import { GET as getReturnDetail } from '../[id]/route'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_HOME = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const ORG_C = '44444444-4444-4444-8444-444444444444'
const RETURN_ID = '55555555-5555-4555-8555-555555555555'

function makeListCtx(overrides: Partial<CrudCtx> = {}): CrudCtx {
  return {
    container: { resolve: (token: string) => (token === 'em' ? mockEm : null) },
    auth: { sub: 'staff-1', tenantId: TENANT_ID, orgId: ORG_HOME },
    selectedOrganizationId: ORG_B,
    organizationIds: [ORG_B],
    organizationScope: {
      tenantId: TENANT_ID,
      selectedId: ORG_B,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
    },
    ...overrides,
  } as unknown as CrudCtx
}

describe('sales returns list & detail authorized organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(isSelectionRejectedByFeatureScope).mockReturnValue(false)
    jest.mocked(findWithDecryption).mockResolvedValue([])
  })

  describe('enrichReturnListResponse (GET /api/sales/returns afterList)', () => {
    it('filters SalesReturnLine by explicit tenantId and authorized organizationIds and passes authorized decrypt org (never raw home auth.orgId)', async () => {
      jest.mocked(findWithDecryption).mockResolvedValueOnce([
        {
          id: 'rl-1',
          salesReturn: RETURN_ID,
          totalNetAmount: '12.50',
          totalGrossAmount: '15.00',
        } as never,
      ])
      const payload: { items: Record<string, unknown>[] } = { items: [{ id: RETURN_ID }] }

      await enrichReturnListResponse(payload, makeListCtx())

      expect(findWithDecryption).toHaveBeenCalledTimes(1)
      const [, , where, , decryptScope] = jest.mocked(findWithDecryption).mock.calls[0]
      expect(where).toEqual({
        salesReturn: { $in: [RETURN_ID] },
        tenantId: TENANT_ID,
        organizationId: { $in: [ORG_B] },
        deletedAt: null,
      })
      expect(decryptScope).toEqual({
        tenantId: TENANT_ID,
        organizationId: ORG_B,
      })
      expect(decryptScope?.organizationId).not.toBe(ORG_HOME)
      expect(payload.items[0]).toMatchObject({
        total_net_amount: 12.5,
        total_net_amount_exact: '12.5',
        total_gross_amount: 15,
        total_gross_amount_exact: '15',
      })
    })

    it('uses null decrypt organizationId for multi-org authorized scope instead of falling back to raw home auth.orgId', async () => {
      const payload: { items: Record<string, unknown>[] } = { items: [{ id: RETURN_ID }] }

      await enrichReturnListResponse(
        payload,
        makeListCtx({
          selectedOrganizationId: null,
          organizationIds: [ORG_B, ORG_C],
          organizationScope: {
            tenantId: TENANT_ID,
            selectedId: null,
            filterIds: [ORG_B, ORG_C],
            allowedIds: [ORG_B, ORG_C],
          },
        }),
      )

      expect(findWithDecryption).toHaveBeenCalledTimes(1)
      const [, , where, , decryptScope] = jest.mocked(findWithDecryption).mock.calls[0]
      expect(where).toEqual({
        salesReturn: { $in: [RETURN_ID] },
        tenantId: TENANT_ID,
        organizationId: { $in: [ORG_B, ORG_C] },
        deletedAt: null,
      })
      expect(decryptScope).toEqual({ tenantId: TENANT_ID, organizationId: null })
    })

    it('supports authorized All organizations scope with tenant filter and null decrypt organizationId', async () => {
      const payload: { items: Record<string, unknown>[] } = { items: [{ id: RETURN_ID }] }

      await enrichReturnListResponse(
        payload,
        makeListCtx({
          selectedOrganizationId: null,
          organizationIds: null,
          organizationScope: {
            tenantId: TENANT_ID,
            selectedId: null,
            filterIds: null,
            allowedIds: null,
          },
        }),
      )

      expect(findWithDecryption).toHaveBeenCalledTimes(1)
      const [, , where, , decryptScope] = jest.mocked(findWithDecryption).mock.calls[0]
      expect(where).toEqual({
        salesReturn: { $in: [RETURN_ID] },
        tenantId: TENANT_ID,
        deletedAt: null,
      })
      expect(where).not.toHaveProperty('organizationId')
      expect(decryptScope).toEqual({ tenantId: TENANT_ID, organizationId: null })
    })

    it.each([
      ['empty organizationIds', { organizationIds: [] as string[], selectedOrganizationId: null }],
      [
        'empty organizationScope filterIds/allowedIds',
        {
          organizationIds: null,
          selectedOrganizationId: null,
          organizationScope: { tenantId: TENANT_ID, selectedId: null, filterIds: [], allowedIds: [] },
        },
      ],
      [
        'rejected organization selection',
        {
          organizationScope: {
            tenantId: TENANT_ID,
            selectedId: null,
            filterIds: [],
            allowedIds: [ORG_B],
            selectionRejected: true,
          },
        },
      ],
      [
        'missing org scope with raw home auth.orgId',
        {
          selectedOrganizationId: null,
          organizationIds: null,
          organizationScope: null,
        },
      ],
      [
        'selectedOrganizationId outside allowedIds',
        {
          selectedOrganizationId: ORG_HOME,
          organizationIds: [ORG_HOME],
          organizationScope: {
            tenantId: TENANT_ID,
            selectedId: ORG_HOME,
            filterIds: [ORG_HOME],
            allowedIds: [ORG_B],
          },
        },
      ],
      [
        'scope tenantId mismatch',
        {
          organizationScope: {
            tenantId: '99999999-9999-4999-8999-999999999999',
            selectedId: ORG_B,
            filterIds: [ORG_B],
            allowedIds: [ORG_B],
          },
        },
      ],
      [
        'disjoint explicit organizationIds vs scope filterIds',
        {
          selectedOrganizationId: null,
          organizationIds: [ORG_C],
          organizationScope: {
            tenantId: TENANT_ID,
            selectedId: null,
            filterIds: [ORG_B],
            allowedIds: [ORG_B, ORG_C],
          },
        },
      ],
      [
        'unresolved tenantless organizationScope (tenantId: null) for non-superadmin',
        {
          selectedOrganizationId: null,
          organizationIds: null,
          organizationScope: {
            tenantId: null,
            selectedId: null,
            filterIds: null,
            allowedIds: null,
          },
        },
      ],
      ['missing tenantId', { auth: { sub: 'staff-1', tenantId: null, orgId: ORG_HOME } }],
    ])('fails closed without querying SalesReturnLine on %s', async (_label, overrides) => {
      const payload: { items: Record<string, unknown>[] } = { items: [{ id: RETURN_ID }] }

      await enrichReturnListResponse(payload, makeListCtx(overrides as Partial<CrudCtx>))

      expect(findWithDecryption).not.toHaveBeenCalled()
      expect(payload.items[0].total_net_amount).toBeUndefined()
      expect(payload.items[0].total_gross_amount).toBeUndefined()
    })
  })

  describe('GET /api/sales/returns/[id]', () => {
    const req = () => new Request(`http://localhost/api/sales/returns/${RETURN_ID}`)

    beforeEach(() => {
      jest.mocked(findOneWithDecryption).mockResolvedValue({
        id: RETURN_ID,
        organizationId: ORG_B,
        order: { id: 'order-1' },
        returnNumber: 'R-100',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      } as never)
    })

    it('scopes header and SalesReturnLine queries and decryption to authorized org scope, never raw home auth.orgId', async () => {
      jest.mocked(getAuthFromRequest).mockResolvedValue({
        sub: 'staff-1',
        tenantId: TENANT_ID,
        orgId: ORG_HOME,
      } as never)
      jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
        selectedId: null,
        filterIds: [ORG_B, ORG_C],
        allowedIds: [ORG_B, ORG_C],
        tenantId: TENANT_ID,
      })

      const response = await getReturnDetail(req(), { params: { id: RETURN_ID } })

      expect(response.status).toBe(200)
      const [, , headerWhere, , headerDecrypt] = jest.mocked(findOneWithDecryption).mock.calls[0]
      expect(headerWhere).toEqual({
        id: RETURN_ID,
        deletedAt: null,
        tenantId: TENANT_ID,
        organizationId: { $in: [ORG_B, ORG_C] },
      })
      expect(headerDecrypt).toEqual({ tenantId: TENANT_ID, organizationId: null })

      const [, , linesWhere, , linesDecrypt] = jest.mocked(findWithDecryption).mock.calls[0]
      expect(linesWhere).toEqual({
        salesReturn: RETURN_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_B,
        deletedAt: null,
      })
      expect(linesDecrypt).toEqual({ tenantId: TENANT_ID, organizationId: ORG_B })
    })

    it('returns 404 without querying when organization scope is explicitly empty', async () => {
      jest.mocked(getAuthFromRequest).mockResolvedValue({
        sub: 'staff-1',
        tenantId: TENANT_ID,
        orgId: ORG_HOME,
      } as never)
      jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
        selectedId: null,
        filterIds: [],
        allowedIds: [],
        tenantId: TENANT_ID,
      })

      const response = await getReturnDetail(req(), { params: { id: RETURN_ID } })

      expect(response.status).toBe(404)
      expect(findOneWithDecryption).not.toHaveBeenCalled()
      expect(findWithDecryption).not.toHaveBeenCalled()
    })

    it('returns 422 and clears selected org cookie when organization selection is rejected', async () => {
      jest.mocked(getAuthFromRequest).mockResolvedValue({
        sub: 'staff-1',
        tenantId: TENANT_ID,
        orgId: ORG_HOME,
      } as never)
      jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_B],
        tenantId: TENANT_ID,
        selectionRejected: true,
      })

      const response = await getReturnDetail(req(), { params: { id: RETURN_ID } })

      expect(response.status).toBe(422)
      expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
      expect(response.headers.get('set-cookie')).toContain('om_selected_org=')
      expect(findOneWithDecryption).not.toHaveBeenCalled()
    })

    it('returns 404 without querying when non-superadmin scope tenantId mismatches auth.tenantId', async () => {
      jest.mocked(getAuthFromRequest).mockResolvedValue({
        sub: 'staff-1',
        tenantId: TENANT_ID,
        orgId: ORG_HOME,
      } as never)
      jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
        selectedId: ORG_B,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        tenantId: '99999999-9999-4999-8999-999999999999',
      })

      const response = await getReturnDetail(req(), { params: { id: RETURN_ID } })

      expect(response.status).toBe(404)
      expect(findOneWithDecryption).not.toHaveBeenCalled()
    })

    it('uses scope.tenantId when superadmin targets another tenant', async () => {
      const targetTenant = '99999999-9999-4999-8999-999999999999'
      jest.mocked(getAuthFromRequest).mockResolvedValue({
        sub: 'super-1',
        tenantId: TENANT_ID,
        orgId: null,
        isSuperAdmin: true,
      } as never)
      jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: targetTenant,
      })

      const response = await getReturnDetail(req(), { params: { id: RETURN_ID } })

      expect(response.status).toBe(200)
      const [, , headerWhere, , headerDecrypt] = jest.mocked(findOneWithDecryption).mock.calls[0]
      expect(headerWhere).toMatchObject({ id: RETURN_ID, tenantId: targetTenant })
      expect(headerDecrypt).toEqual({ tenantId: targetTenant, organizationId: null })
    })

    it('returns 403 when selection is rejected by feature scope', async () => {
      jest.mocked(getAuthFromRequest).mockResolvedValue({
        sub: 'staff-1',
        tenantId: TENANT_ID,
        orgId: ORG_HOME,
      } as never)
      jest.mocked(isSelectionRejectedByFeatureScope).mockReturnValue(true)
      jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_B],
        tenantId: TENANT_ID,
        selectionRejected: true,
      })

      const response = await getReturnDetail(req(), { params: { id: RETURN_ID } })

      expect(response.status).toBe(403)
      expect(findOneWithDecryption).not.toHaveBeenCalled()
    })
  })
})

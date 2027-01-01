/** @jest-environment node */
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { enrichShipmentListResponse } from '../route'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_HOME = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const ORG_C = '44444444-4444-4444-8444-444444444444'

function makeCtx(overrides: Partial<CrudCtx> = {}): CrudCtx {
  return {
    container: { resolve: (token: string) => (token === 'em' ? {} : null) },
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

describe('enrichShipmentListResponse authorized organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(findWithDecryption).mockImplementation(async (_em, entity: unknown) => {
      const name = typeof entity === 'function' ? entity.name : String(entity)
      if (name === 'SalesShipmentItem') {
        return [{ id: 'si-1', shipment: 'shp-1', orderLine: 'ol-1', quantity: '2', metadata: null }] as never
      }
      if (name === 'SalesShippingMethod') {
        return [{ id: 'sm-1', code: 'EXP', name: 'Express' }] as never
      }
      if (name === 'DictionaryEntry') {
        return [{ id: 'st-1', value: 'shipped', label: 'Shipped' }] as never
      }
      if (name === 'SalesOrderLine') {
        return [{ id: 'ol-1', lineNumber: 1, name: 'Widget', catalogSnapshot: null }] as never
      }
      return [] as never
    })
  })

  it('passes authorized selected org (never raw home auth.orgId) in where and decrypt scope for all lookups', async () => {
    const payload: { items: Record<string, unknown>[] } = {
      items: [{ id: 'shp-1', shipping_method_id: 'sm-1', status_entry_id: 'st-1', status: null }],
    }

    await enrichShipmentListResponse(payload, makeCtx())

    expect(findWithDecryption).toHaveBeenCalledTimes(4)
    for (const [, , where, , decryptScope] of jest.mocked(findWithDecryption).mock.calls) {
      expect(where).toMatchObject({ tenantId: TENANT_ID, organizationId: { $in: [ORG_B] } })
      expect(decryptScope).toEqual({ tenantId: TENANT_ID, organizationId: ORG_B })
      expect(decryptScope?.organizationId).not.toBe(ORG_HOME)
    }
  })

  it('uses null decrypt organizationId for multi-org authorized scope instead of raw home auth.orgId', async () => {
    const payload: { items: Record<string, unknown>[] } = {
      items: [{ id: 'shp-1', shipping_method_id: 'sm-1', status_entry_id: 'st-1', status: null }],
    }

    await enrichShipmentListResponse(
      payload,
      makeCtx({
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

    expect(findWithDecryption).toHaveBeenCalledTimes(4)
    for (const [, , where, , decryptScope] of jest.mocked(findWithDecryption).mock.calls) {
      expect(where).toMatchObject({ tenantId: TENANT_ID, organizationId: { $in: [ORG_B, ORG_C] } })
      expect(decryptScope).toEqual({ tenantId: TENANT_ID, organizationId: null })
    }
  })

  it('supports authorized All organizations view with tenant filter and null decrypt organizationId', async () => {
    const payload: { items: Record<string, unknown>[] } = {
      items: [{ id: 'shp-1', shipping_method_id: 'sm-1', status_entry_id: 'st-1', status: null }],
    }

    await enrichShipmentListResponse(
      payload,
      makeCtx({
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

    expect(findWithDecryption).toHaveBeenCalledTimes(4)
    for (const [, , where, , decryptScope] of jest.mocked(findWithDecryption).mock.calls) {
      expect(where).toMatchObject({ tenantId: TENANT_ID })
      expect(where).not.toHaveProperty('organizationId')
      expect(decryptScope).toEqual({ tenantId: TENANT_ID, organizationId: null })
    }
  })

  it.each([
    ['empty organizationIds (deny-all)', { organizationIds: [] as string[], selectedOrganizationId: null }],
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
  ])('fails closed with zero DB queries on %s', async (_label, overrides) => {
    const payload: { items: Record<string, unknown>[] } = {
      items: [{ id: 'shp-1', shipping_method_id: 'sm-1', status_entry_id: 'st-1', status: null }],
    }

    await enrichShipmentListResponse(payload, makeCtx(overrides as Partial<CrudCtx>))

    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(payload.items[0].items).toBeUndefined()
    expect(payload.items[0].shipping_method_name).toBeUndefined()
    expect(payload.items[0].status_label).toBeUndefined()
  })
})

/** @jest-environment node */

import type { NextRequest } from 'next/server'

const mockStatement = {
  id: '11111111-1111-4111-8111-111111111111',
  status: 'draft',
  actorRole: null,
  referencedStatements: [],
}
const mockEm = {}
const mockReadPacket = jest.fn().mockResolvedValue({ readiness: { ready: false, reasons: ['eudr.gate.manualReview'] } })
const mockQuery = jest.fn()

jest.mock('#generated/entities.ids.generated', () => ({
  E: { customers: { customer_entity: 'customers:customer_entity' } },
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async () => mockStatement),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({
    sub: 'user-1',
    tenantId: 'tenant-1',
    orgId: 'org-1',
    isSuperAdmin: false,
  })),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (key: string) => {
      if (key === 'em') return mockEm
      if (key === 'queryEngine') return { query: mockQuery }
      throw new Error(`[internal] unexpected container key: ${key}`)
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({ selectedId: 'org-1' })),
}))

jest.mock('../../lib/statement-packet', () => ({
  readPacket: (...args: []) => mockReadPacket(...args),
}))

import { GET } from '../statements/[id]/readiness/route'
import { GET as exportStatement } from '../statements/[id]/export/route'

describe('EUDR statement readiness route', () => {
  it('uses the same scoped packet decision as export', async () => {
    const request = new Request(
      `http://localhost/api/eudr/statements/${mockStatement.id}/readiness`,
    ) as NextRequest
    const response = await GET(request, {
      params: Promise.resolve({ id: mockStatement.id }),
    })

    expect(response.status).toBe(200)
    expect(mockReadPacket).toHaveBeenCalledWith(mockEm, mockStatement)
    expect(await response.json()).toMatchObject({ allowed: false, reasons: ['eudr.gate.manualReview'] })
  })

  it('resolves all 101 live plot suppliers in batches and never refreshes a filed packet', async () => {
    const plots = Array.from({ length: 101 }, (_, index) => ({
      id: 'plot-' + index,
      supplierEntityId: 'supplier-' + index,
      geometry: { type: 'Point', coordinates: [10, 12] },
    }))
    mockReadPacket.mockResolvedValueOnce({ source: 'live', plots, submissions: [] })
      .mockResolvedValueOnce({ source: 'filed', plots: [
        { ...plots[0], supplierSnapshot: { displayName: 'Filed supplier' } }, plots[1],
      ], submissions: [] })
    mockQuery.mockImplementation((_entity, { filters }) => ({
      items: filters.id.$in.map((id: string) => ({ id, display_name: id + ' name' })),
    }))
    const request = { nextUrl: new URL('http://localhost/export?format=geojson') } as NextRequest
    const context = { params: Promise.resolve({ id: mockStatement.id }) }
    const live = await (await exportStatement(request, context)).json()
    expect(live.features[100].properties.supplierName).toBe('supplier-100 name')
    expect(mockQuery.mock.calls.map(([, query]) => query.page.pageSize)).toEqual([100, 1])
    const filed = await (await exportStatement(request, context)).json()
    expect(filed.features.map((feature: { properties: { supplierName: string | null } }) =>
      feature.properties.supplierName)).toEqual(['Filed supplier', null])
    expect(mockQuery).toHaveBeenCalledTimes(2)
  })
})

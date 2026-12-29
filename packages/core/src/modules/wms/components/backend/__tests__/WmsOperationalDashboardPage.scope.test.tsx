/**
 * @jest-environment jsdom
 */

import { act, screen } from '@testing-library/react'
import { emitOrganizationScopeChanged, getCurrentOrganizationScope } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import type { OperationalDashboardPayload } from '../../../lib/loadOperationalDashboard'
import WmsOperationalDashboardPage from '../WmsOperationalDashboardPage'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))

jest.mock('next/navigation', () => ({
  usePathname: () => '/backend/wms',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}))

const mockApiCall = jest.fn()

test('hides the previous organization’s lots while the new dashboard loads', async () => {
  const firstOrganization = { tenantId: 'tenant', organizationId: 'org-a' }
  const secondOrganization = { tenantId: 'tenant', organizationId: 'org-b' }
  const emptyDashboard: OperationalDashboardPayload = {
    lastUpdatedAt: '2026-12-01T10:00:00.000Z',
    warehouseId: null,
    kpis: [],
    expiryLots: [],
    monthlyTrends: [],
    recentActivity: [],
  }
  const firstDashboard: OperationalDashboardPayload = {
    ...emptyDashboard,
    expiryLots: [{
      id: 'lot-a',
      lotNumber: 'First organization lot',
      sku: 'SKU-A',
      catalogVariantId: 'variant-a',
      expiresAt: '2026-11-30T10:00:00.000Z',
      availableQuantity: 5,
      status: 'available',
      updatedAt: null,
      category: 'pastDue',
    }],
  }
  const nextDashboard = Promise.withResolvers<{ ok: boolean; result: OperationalDashboardPayload }>()
  mockApiCall.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/wms/dashboard/operational?')) {
      return getCurrentOrganizationScope().organizationId === firstOrganization.organizationId
        ? { ok: true, result: firstDashboard }
        : nextDashboard.promise
    }
    return { ok: true, result: { items: [], total: 0 } }
  })

  emitOrganizationScopeChanged(firstOrganization)
  renderWithProviders(<WmsOperationalDashboardPage />)
  expect(await screen.findByText('First organization lot')).toBeVisible()

  await act(async () => emitOrganizationScopeChanged(secondOrganization))
  expect(screen.queryByText('First organization lot')).not.toBeInTheDocument()

  nextDashboard.resolve({ ok: true, result: emptyDashboard })
  expect(await screen.findByText('No expired lots with available stock.')).toBeVisible()
})

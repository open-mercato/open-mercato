/** @jest-environment jsdom */
import * as React from 'react'
import { render, screen } from '@testing-library/react'
import { LeaderBlock, StatusStripBlock } from '../generated-view/blocks'
import { DEFAULT_SETTINGS } from '../custom-metric/config'

const mockFetch = jest.fn()
const mockCatalog = [{ entityType: 'sales:orders' }]

jest.mock('@open-mercato/ui/backend/dashboard/widgetData', () => ({ useWidgetData: () => mockFetch }))
jest.mock('@open-mercato/ui/backend/charts', () => ({ TileHeader: () => null }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useLocale: () => 'en',
  useT: () => (key: string, params?: { share: string }) => params?.share ? `Share ${params.share}` : key,
}))
jest.mock('../custom-metric/lib', () => ({
  useCustomMetricCatalog: () => ({ catalog: mockCatalog }),
  normalizeSettings: (settings: unknown) => settings,
  findField: () => null,
  buildRequest: (settings: typeof DEFAULT_SETTINGS) => ({
    entityType: settings.entityType,
    metric: { field: 'total', aggregate: settings.aggregate },
    groupBy: { field: settings.groupByField, limit: settings.limit, resolveLabels: true },
    dateRange: { field: 'createdAt', preset: 'last_year' },
    filters: [{ field: 'status', operator: 'eq', value: 'paid' }],
  }),
}))

beforeEach(() => { mockFetch.mockReset() })

it.each([
  { field: 'channelId', limit: 5, total: 100, share: '10%' },
  { field: 'customerEntityId', limit: 10, total: 200, share: '5%' },
])('uses all $field revenue for the leader and the remainder', async ({ field, limit, total, share }) => {
  mockFetch.mockResolvedValueOnce({
    value: limit * 10,
    data: Array.from({ length: limit }, (_, index) => ({ groupKey: String(index), groupLabel: `Leader ${index}`, value: 10 })),
  }).mockResolvedValueOnce({ value: total, data: [] })
  const { container } = render(<LeaderBlock
    title="Revenue"
    settings={{ ...DEFAULT_SETTINGS, entityType: 'sales:orders', groupByField: field, aggregate: 'sum', limit }}
    context={{ userId: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' }}
    refreshToken={0}
  />)
  await screen.findByText(`Share ${share}`)
  expect(mockFetch).toHaveBeenCalledTimes(2)
  const [request] = mockFetch.mock.calls[0]
  expect(request.groupBy).toEqual({ field, limit, resolveLabels: true })
  expect(mockFetch).toHaveBeenNthCalledWith(2, { ...request, groupBy: undefined })
  const segments = container.querySelectorAll<HTMLSpanElement>('div[aria-hidden="true"] > span')
  expect(segments[0].style.width).toBe(share)
  expect(segments[segments.length - 1].style.width).toBe(`${100 - (segments.length - 1) * Number.parseInt(share, 10)}%`)
})

it.each([LeaderBlock, StatusStripBlock])('shows group averages without shares in %p', async (Block) => {
  mockFetch.mockResolvedValue({
    value: 60,
    data: [
      { groupKey: 'web', groupLabel: 'Web', value: 100 },
      { groupKey: 'shop', groupLabel: 'Shop', value: 50 },
    ],
  })
  const { container } = render(<Block
    title="Average order value"
    settings={{ ...DEFAULT_SETTINGS, entityType: 'sales:orders', groupByField: 'channelId', aggregate: 'avg', limit: 2 }}
    context={{ userId: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' }}
    refreshToken={0}
  />)
  await screen.findByText('100')
  expect(mockFetch).toHaveBeenCalledTimes(1)
  expect(container.textContent).not.toContain('%')
  expect(container.querySelector('div[aria-hidden="true"] > span')).toBeNull()
})

it('keeps the status strip limited while using every matching record for shares', async () => {
  mockFetch.mockResolvedValueOnce({
    value: 3,
    data: [{ groupKey: 'ready', groupLabel: 'Ready', value: 3 }],
  }).mockResolvedValueOnce({ value: 12, data: [] })
  render(<StatusStripBlock
    title="Order status"
    settings={{ ...DEFAULT_SETTINGS, entityType: 'sales:orders', groupByField: 'status', aggregate: 'count', limit: 1 }}
    context={{ userId: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' }}
    refreshToken={0}
  />)
  await screen.findByText('25%')
  expect(screen.getAllByRole('listitem')).toHaveLength(1)
})

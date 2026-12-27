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
  buildRequest: (settings: unknown) => settings,
}))

it.each([
  { field: 'channelId', limit: 5, total: 100, share: '10%' },
  { field: 'customerEntityId', limit: 10, total: 200, share: '5%' },
])('uses all $field revenue for the leader and the remainder', async ({ field, limit, total, share }) => {
  mockFetch.mockResolvedValue({
    value: total,
    data: Array.from({ length: limit }, (_, index) => ({ groupKey: String(index), groupLabel: `Leader ${index}`, value: 10 })),
  })
  const { container } = render(<LeaderBlock
    title="Revenue"
    settings={{ ...DEFAULT_SETTINGS, entityType: 'sales:orders', groupByField: field, aggregate: 'sum', limit }}
    context={{ userId: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' }}
    refreshToken={0}
  />)
  await screen.findByText(`Share ${share}`)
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
  expect(container.textContent).not.toContain('%')
  expect(container.querySelector('div[aria-hidden="true"] > span')).toBeNull()
})

/**
 * @jest-environment jsdom
 */

import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import DatabaseUsageClient from '../DatabaseUsageClient'
import type { UsageRankingTableProps } from '../UsageRankingTable'

jest.mock('next/dynamic', () => () => () => null)
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({ useGuardedMutation: () => ({}) }))
jest.mock('../EntityDetailDrawer', () => ({ EntityDetailDrawer: () => null }))
jest.mock('../UsagePageHeader', () => ({ UsagePageHeader: () => null }))
jest.mock('../UsageKpiSummary', () => ({ UsageKpiSummary: () => null }))
jest.mock('../UsageStatusBanners', () => ({ UsageStatusBanners: () => null }))
jest.mock('../UsageRankingTable', () => ({
  UsageRankingTable: ({ metric, items }: UsageRankingTableProps) => (
    <output data-testid="ranking">{metric} {items.map((item) => item.id).join(',')}</output>
  ),
}))

it('hides the previous ranking on a failed metric change and retries the selected metric in either direction', async () => {
  const size = { ok: true, result: { metric: 'size', items: [{ id: 'large' }, { id: 'many' }], modules: [], treemap: {}, pagination: {} } }
  const records = { ok: true, result: { ...size.result, metric: 'records', items: [...size.result.items].reverse() } }
  const mockCall = apiCall as jest.Mock
  mockCall.mockResolvedValueOnce(size)
    .mockResolvedValueOnce({ ok: false, status: 503 })
    .mockResolvedValueOnce(records)
    .mockRejectedValueOnce(new Error('interrupted'))
    .mockResolvedValueOnce(size)

  renderWithProviders(<DatabaseUsageClient />)
  expect((await screen.findByTestId('ranking')).textContent).toBe('size large,many')
  fireEvent.click(screen.getByRole('button', { name: 'Estimated records' }))
  const retryRecords = await screen.findByRole('button', { name: 'Retry' })
  expect(screen.queryByTestId('ranking')).toBeNull()
  fireEvent.click(retryRecords)
  expect((await screen.findByTestId('ranking')).textContent).toBe('records many,large')
  expect(mockCall).toHaveBeenLastCalledWith(expect.stringContaining('metric=records'))
  fireEvent.click(screen.getByRole('button', { name: 'Disk size' }))
  const retrySize = await screen.findByRole('button', { name: 'Retry' })
  expect(screen.queryByTestId('ranking')).toBeNull()
  fireEvent.click(retrySize)
  expect((await screen.findByTestId('ranking')).textContent).toBe('size large,many')
  expect(mockCall).toHaveBeenLastCalledWith(expect.stringContaining('metric=size'))
})

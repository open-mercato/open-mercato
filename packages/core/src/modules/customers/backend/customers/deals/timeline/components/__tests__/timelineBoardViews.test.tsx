/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'
import { fetchAssignableStaffMembers } from '@open-mercato/core/modules/customers/lib/assignableStaff'
import { DealsTimelineBoard, NoResultsActions, shouldShowWonAmounts } from '../DealsTimelineBoard'
import { emptyTimelineFilters } from '../useTimelineUrlState'

jest.mock('next/navigation', () => ({
  usePathname: jest.fn(),
  useRouter: jest.fn(),
  useSearchParams: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/modules/useModuleEnabled', () => ({ useModuleEnabled: jest.fn() }))
jest.mock('@open-mercato/ui/backend/utils/useCurrentUserId', () => ({ useCurrentUserId: () => null }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'),
  readApiResultOrThrow: jest.fn(() => new Promise(() => {})),
}))
jest.mock('@open-mercato/core/modules/customers/lib/assignableStaff', () => ({ fetchAssignableStaffMembers: jest.fn() }))

describe('DealsTimelineBoard roster', () => {
  it('uses the auth roster until Staff is confirmed enabled', async () => {
    const fetchRoster = jest.mocked(fetchAssignableStaffMembers).mockResolvedValue([])
    jest.mocked(useModuleEnabled).mockReturnValue(null)
    const queryClient = new QueryClient()
    const board = () => (
      <QueryClientProvider client={queryClient}>
        <I18nProvider locale="en" dict={{}}>
          <DealsTimelineBoard
            state={{ bucket: 'week', groupBy: 'owner', from: null, filters: emptyTimelineFilters(), dealId: null }}
            update={jest.fn()}
            permissions={{ loaded: true, canManage: false, canViewPipelines: false, canUsePerspectives: false }}
          />
        </I18nProvider>
      </QueryClientProvider>
    )
    const { rerender } = render(board())
    await waitFor(() => expect(fetchRoster).toHaveBeenLastCalledWith('', expect.objectContaining({ staffEnabled: false })))

    jest.mocked(useModuleEnabled).mockReturnValue(true)
    rerender(board())
    await waitFor(() => expect(fetchRoster).toHaveBeenLastCalledWith('', expect.objectContaining({ staffEnabled: true })))
  })
})

describe('shouldShowWonAmounts', () => {
  it('shows won totals only when closed deals are on the board', () => {
    expect(shouldShowWonAmounts({ excludeClosed: true, status: [] })).toBe(false)
    expect(shouldShowWonAmounts({ excludeClosed: false, status: [] })).toBe(true)
    expect(shouldShowWonAmounts({ excludeClosed: true, status: ['open'] })).toBe(false)
    expect(shouldShowWonAmounts({ excludeClosed: false, status: ['Win'] })).toBe(true)
    expect(shouldShowWonAmounts({ excludeClosed: true, status: ['won'] })).toBe(true)
  })
})

describe('NoResultsActions', () => {
  it('renders nothing without actions', () => {
    const { container } = render(<NoResultsActions actions={[]} />)
    expect(container.innerHTML).toBe('')
  })

  it('promotes only the first action and demotes the rest', () => {
    const clear = jest.fn()
    const showClosed = jest.fn()
    const next = jest.fn()
    render(
      <NoResultsActions
        actions={[
          { id: 'clear-filters', label: 'Clear filters', onClick: clear },
          { id: 'show-closed', label: 'Show closed deals', onClick: showClosed },
          { id: 'jump-next', label: 'Jump to next deal', onClick: next },
        ]}
      />,
    )
    const primary = screen.getByRole('button', { name: 'Clear filters' })
    const secondary = screen.getByRole('button', { name: 'Show closed deals' })
    expect(primary.getAttribute('data-action-id')).toBe('clear-filters')
    expect(primary.className).not.toBe(secondary.className)
    expect(secondary.className).toBe(screen.getByRole('button', { name: 'Jump to next deal' }).className)
    fireEvent.click(secondary)
    expect(showClosed).toHaveBeenCalledTimes(1)
    fireEvent.click(primary)
    expect(clear).toHaveBeenCalledTimes(1)
  })
})

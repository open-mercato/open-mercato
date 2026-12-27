/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import PromotionsListPage from '../page'
import { flash } from '@open-mercato/ui/backend/FlashMessages'

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

const apiCallMock = jest.fn()
const listReads = () => apiCallMock.mock.calls.filter(([url]) => url.startsWith('/api/promotions?'))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))
jest.mock('@open-mercato/ui/backend/hooks/useUrlSearchState', () => ({
  useUrlSearchState: () => React.useState(''),
}))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ isReady: true, payload: { grantedFeatures: [] } }),
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: jest.fn(), retryLastMutation: jest.fn() }),
}))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(), ConfirmDialogElement: null }),
}))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: jest.fn() }))
jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageHeader: () => null,
}))

const fixtures = [
  { id: 'promotion-winter', name: 'Winter promotion', tags: ['winter-test'] },
  { id: 'promotion-summer', name: 'Summer promotion', tags: ['summer-test'] },
].map((row, order) => ({
  ...row, order, active: true, cumulative: true, startsAt: null, endsAt: null,
}))

describe('Promotions list tag filtering', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
    apiCallMock.mockImplementation(async (url: string) => {
      const { pathname, searchParams: params } = new URL(url, 'http://localhost')
      if (pathname === '/api/promotions/summaries') return { ok: true, result: { items: [] } }
      const tags = params.get('tags')?.split(',') ?? []
      const items = tags.length ? fixtures.filter((row) => row.tags.some((tag) => tags.includes(tag))) : fixtures
      return { ok: true, result: { items, total: items.length, page: 1, totalPages: 1 } }
    })
  })

  it('keeps typed tags as chips, applies the tags query, and restores the list when removed', async () => {
    renderWithProviders(<PromotionsListPage />)
    expect(await screen.findByText('Winter promotion')).toBeInTheDocument()
    expect(screen.getByText('Summer promotion')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /^Filters/ }))
    const group = screen.getByRole('group', { name: 'Tags' })
    const input = within(group).getByRole('textbox')
    fireEvent.change(input, { target: { value: '  winter-test  ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(within(group).getByText('winter-test')).toBeInTheDocument()
    expect(input).toHaveValue('')
    expect(screen.getByText('Summer promotion')).toBeInTheDocument()

    fireEvent.click(screen.getAllByRole('button', { name: 'Apply' })[0])
    await waitFor(() => expect(screen.queryByText('Summer promotion')).not.toBeInTheDocument())
    expect(screen.getByText('Winter promotion')).toBeInTheDocument()
    expect(new URL(listReads().at(-1)?.[0], 'http://localhost').searchParams.get('tags')).toBe('winter-test')

    fireEvent.click(screen.getByRole('button', { name: /^Filters/ }))
    const reopenedGroup = screen.getByRole('group', { name: 'Tags' })
    expect(within(reopenedGroup).getByText('winter-test')).toBeInTheDocument()
    const reopenedInput = within(reopenedGroup).getByRole('textbox')
    fireEvent.change(reopenedInput, { target: { value: 'summer-test' } })
    fireEvent.keyDown(reopenedInput, { key: 'Enter' })
    fireEvent.click(screen.getAllByRole('button', { name: 'Apply' })[0])
    expect(await screen.findByText('Summer promotion')).toBeInTheDocument()
    expect(screen.getByText('Winter promotion')).toBeInTheDocument()
    expect(new URL(listReads().at(-1)?.[0], 'http://localhost').searchParams.get('tags')).toBe('winter-test,summer-test')

    fireEvent.click(screen.getByRole('button', { name: 'Tags: winter-test ×' }))
    await waitFor(() => expect(screen.queryByText('Winter promotion')).not.toBeInTheDocument())
    expect(screen.getByText('Summer promotion')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Tags: summer-test ×' }))
    expect(await screen.findByText('Winter promotion')).toBeInTheDocument()
    expect(new URL(listReads().at(-1)?.[0], 'http://localhost').searchParams.has('tags')).toBe(false)
  })
  it('rejects a comma-containing tag without submitting ambiguous API filters', async () => {
    renderWithProviders(<PromotionsListPage />)
    await screen.findByText('Winter promotion')
    const reads = listReads().length
    fireEvent.click(screen.getByRole('button', { name: /^Filters/ }))
    const input = within(screen.getByRole('group', { name: 'Tags' })).getByRole('textbox')
    fireEvent.change(input, { target: { value: 'winter,test' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.click(screen.getAllByRole('button', { name: 'Apply' })[0])
    expect(flash).toHaveBeenCalledWith('Tags containing commas cannot be used as filters.', 'error')
    expect(listReads()).toHaveLength(reads)
    expect(screen.getByText('Winter promotion')).toBeInTheDocument()
    expect(screen.getByText('Summer promotion')).toBeInTheDocument()
  })

})

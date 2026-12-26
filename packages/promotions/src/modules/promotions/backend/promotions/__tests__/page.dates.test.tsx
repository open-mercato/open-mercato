/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { screen, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import PromotionsListPage from '../page'

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

const apiCallMock = jest.fn()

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

const rows = [
  {
    id: 'promo-ends-pg',
    name: 'Ends Only Postgres',
    startsAt: null,
    endsAt: '2026-10-31 23:59:59.999+00',
  },
  {
    id: 'promo-starts-pg',
    name: 'Starts Only Postgres',
    startsAt: '2026-10-01 00:00:00+00',
    endsAt: null,
  },
  {
    id: 'promo-both-iso',
    name: 'Both ISO',
    startsAt: '2026-10-01T00:00:00.000Z',
    endsAt: '2026-10-31T23:59:59.999Z',
  },
  {
    id: 'promo-both-offset',
    name: 'Both Offset Postgres',
    startsAt: '2026-09-30 20:00:00-04',
    endsAt: '2026-11-01 00:59:59.999+01',
  },
  {
    id: 'promo-null',
    name: 'No Dates',
    startsAt: null,
    endsAt: null,
  },
  {
    id: 'promo-invalid',
    name: 'Invalid Dates',
    startsAt: 'not-a-date',
    endsAt: '2026-02-31 23:59:59.999+00',
  },
].map((row, order) => ({
  ...row,
  description: null,
  order,
  active: true,
  cumulative: true,
  tags: [],
  excludedTags: [],
  updatedAt: '2026-10-01T00:00:00.000Z',
}))

describe('Promotions list date window display', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
    apiCallMock.mockImplementation(async (url: string) => {
      const { pathname } = new URL(url, 'http://localhost')
      if (pathname === '/api/promotions/summaries') return { ok: true, result: { items: [] } }
      return { ok: true, result: { items: rows, total: rows.length, page: 1, totalPages: 1 } }
    })
  })

  it('renders startsAt, endsAt, both, null, and invalid date windows for ISO and Postgres timestamps', async () => {
    renderWithProviders(<PromotionsListPage />)

    const cardFor = async (name: string) => {
      const title = await screen.findByText(name)
      const card = title.closest('[data-slot="card-content"]')
      expect(card).not.toBeNull()
      return within(card as HTMLElement)
    }

    const endsOnly = await cardFor('Ends Only Postgres')
    expect(endsOnly.getByText(/Ends .*31.*2026/)).toBeInTheDocument()
    expect(endsOnly.queryByText('No date restriction')).not.toBeInTheDocument()

    const startsOnly = await cardFor('Starts Only Postgres')
    expect(startsOnly.getByText(/Starts .*1.*2026/)).toBeInTheDocument()
    expect(startsOnly.queryByText('No date restriction')).not.toBeInTheDocument()

    const bothIso = await cardFor('Both ISO')
    expect(bothIso.getByText(/Starts .*1.*2026.* · Ends .*31.*2026/)).toBeInTheDocument()
    expect(bothIso.queryByText('No date restriction')).not.toBeInTheDocument()

    const bothOffset = await cardFor('Both Offset Postgres')
    expect(bothOffset.getByText(/Starts .*1.*2026.* · Ends .*31.*2026/)).toBeInTheDocument()
    expect(bothOffset.queryByText('No date restriction')).not.toBeInTheDocument()

    const noDates = await cardFor('No Dates')
    expect(noDates.getByText('No date restriction')).toBeInTheDocument()

    const invalidDates = await cardFor('Invalid Dates')
    expect(invalidDates.getByText('No date restriction')).toBeInTheDocument()
  })
})

/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { QueryClient } from '@tanstack/react-query'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import ServicesDataTable from '../ServicesDataTable'

const mockPush = jest.fn()
const mockApiCall = jest.fn()
const mockReadApiResultOrThrow = jest.fn()

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn(), refresh: jest.fn() }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'),
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 1,
}))

jest.mock('@open-mercato/ui/backend/injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false }),
}))

const SERVICE_ID = '11111111-1111-4111-8111-111111111111'
const SERVICE_PATH = `/backend/catalog/services/${SERVICE_ID}/edit`

describe('ServicesDataTable navigation permissions', () => {
  let queryClient: QueryClient

  beforeEach(() => {
    jest.clearAllMocks()
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
    mockApiCall.mockResolvedValue({ ok: true, result: { ok: false, granted: ['catalog.services.view'] } })
    mockReadApiResultOrThrow.mockResolvedValue({
      items: [{ id: SERVICE_ID, title: 'Workshop', isActive: true }],
      total: 1,
      totalPages: 1,
    })
  })

  afterEach(() => {
    queryClient.clear()
  })

  async function renderList() {
    renderWithProviders(<ServicesDataTable />, { queryClient })
    await screen.findByText('Workshop')
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledWith('/api/auth/feature-check', expect.anything()))
  }

  it('lets a viewer open a service from its row and View action without mutation controls', async () => {
    await renderList()

    const row = screen.getByText('Workshop').closest('tr')!
    fireEvent.click(screen.getByText('Workshop'))
    expect(mockPush).toHaveBeenCalledWith(SERVICE_PATH)

    fireEvent.click(within(row).getByRole('button', { name: /actions/i }))
    expect(screen.getByRole('menuitem', { name: 'View' })).toHaveAttribute('href', SERVICE_PATH)
    expect(screen.queryByRole('menuitem', { name: 'Edit' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Delete' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Create' })).not.toBeInTheDocument()
  })

  it('keeps edit, delete and create controls for a wildcard manager', async () => {
    mockApiCall.mockResolvedValue({ ok: true, result: { ok: false, granted: ['catalog.*'] } })
    await renderList()

    expect(await screen.findByRole('link', { name: 'Create' })).toBeInTheDocument()
    fireEvent.click(screen.getByText('Workshop'))
    expect(mockPush).toHaveBeenCalledWith(SERVICE_PATH)
    fireEvent.click(within(screen.getByText('Workshop').closest('tr')!).getByRole('button', { name: /actions/i }))
    expect(screen.getByRole('menuitem', { name: 'Edit' })).toHaveAttribute('href', SERVICE_PATH)
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'View' })).not.toBeInTheDocument()
  })
})

/** @jest-environment jsdom */

import '@testing-library/jest-dom'
import { QueryClient } from '@tanstack/react-query'
import { fireEvent, screen, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { ModulesTable } from '../ModulesTable'
import strings from '../../i18n/en.json'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ readApiResultOrThrow: jest.fn() }))
jest.mock('@open-mercato/ui/backend/injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false, error: null }),
}))
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
}))

const readInventory = jest.mocked(readApiResultOrThrow)

describe('ModulesTable', () => {
  beforeEach(() => readInventory.mockReset())

  it('renders inactive capabilities, keeps filter controls available, and expands details', async () => {
    readInventory.mockResolvedValueOnce({
      modules: [
        {
          id: 'customers', title: 'Customers', requires: [], requiredBy: [],
          optionalRequires: ['progress', 'staff'],
          inactiveOptional: [{ moduleId: 'staff', capabilityKey: 'customers.optionalRequires.staff' }],
        },
        { id: 'configs', title: 'Configs', requires: [], optionalRequires: [], requiredBy: [], inactiveOptional: [] },
      ],
    })

    renderWithProviders(<ModulesTable />, { dict: strings })

    const configs = await screen.findByRole('row', { name: /configs/i })
    expect(configs).toBeVisible()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Only modules with inactive integrations' }))
    expect(configs).not.toBeInTheDocument()

    const customers = screen.getByRole('row', { name: /customers/i })
    const activeIntegration = within(customers).getByText('progress', { exact: true })
    expect(activeIntegration).toBeVisible()
    expect(within(activeIntegration).getByRole('img', { name: 'Active' })).toBeVisible()
    expect(activeIntegration).toHaveTextContent(/^progress$/)
    const inactiveIntegration = within(customers).getByText('staff', { exact: true })
    expect(inactiveIntegration).toBeVisible()
    expect(within(inactiveIntegration).getByRole('img', { name: 'Inactive' })).toBeVisible()
    expect(inactiveIntegration).toHaveTextContent(/^staff$/)
    fireEvent.click(within(customers).getByRole('button', { name: 'Expand row' }))
    expect(screen.getByText('This capability requires staff.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Copy module doctor command' })).toBeVisible()
  })

  it('renders load failures and allows retrying', async () => {
    readInventory.mockRejectedValueOnce(new Error('[internal] simulated failure'))
    readInventory.mockResolvedValueOnce({ modules: [] })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    renderWithProviders(<ModulesTable />, { dict: strings, queryClient })

    expect(await screen.findByRole('alert')).toHaveTextContent('The module inventory could not be loaded.')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('No enabled modules.')).toBeVisible()
  })
})

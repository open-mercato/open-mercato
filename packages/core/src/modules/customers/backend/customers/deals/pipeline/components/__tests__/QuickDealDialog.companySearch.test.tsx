/**
 * @jest-environment jsdom
 *
 * Guards #14777: the Company field offered only the companies the page had preloaded (the first 100
 * by name), so any other company could not be picked and typing its name said there was no match.
 */
import * as React from 'react'
import { fireEvent, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { registerEnabledModuleIds } from '@open-mercato/shared/modules/widgets/injection-loader'
import { QuickDealDialog } from '../QuickDealDialog'

const mockCreateCrud = jest.fn(async (..._args: unknown[]) => ({ result: { id: 'new-deal' } }))
jest.mock('@open-mercato/ui/backend/utils/customFieldForms', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/customFieldForms'),
  fetchCustomFieldFormStructure: async () => ({ definitions: [], metadata: {} }),
}))
jest.mock('@open-mercato/ui/backend/utils/crud', () => ({ createCrud: (...args: unknown[]) => mockCreateCrud(...args) }))
jest.mock('@open-mercato/ui/backend/fields/registry', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/fields/registry'),
  loadGeneratedFieldRegistrations: async () => {},
}))
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }),
  usePathname: () => '/backend/customers/deals/pipeline',
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock('@open-mercato/core/modules/customers/components/detail/DealTypeField', () => ({ DealTypeField: () => null }))

function renderDialog(props: Partial<React.ComponentProps<typeof QuickDealDialog>>) {
  return renderWithProviders(
    <QuickDealDialog
      open
      context={{ pipelineId: 'p-1', pipelineName: 'Sales', pipelineStageId: 's-1', pipelineStageLabel: 'Qualified' }}
      onClose={jest.fn()}
      onCreated={jest.fn()}
      companies={[{ id: 'company-1', label: 'Acme' }]}
      currencies={[{ code: 'USD', isBase: true }]}
      {...props}
    />,
  )
}

beforeEach(() => {
  mockCreateCrud.mockClear()
  registerEnabledModuleIds(['customers'])
})

it('finds a company outside the preloaded list and saves the deal with it', async () => {
  const searchCompanies = jest.fn(async (_query: string) => [{ id: 'company-900', label: 'Zenith Works' }])
  const view = renderDialog({ searchCompanies })
  const field = await view.findByPlaceholderText('Pick a company or add new…')

  fireEvent.focus(field)
  expect(await view.findByText('Acme')).toBeInTheDocument()
  fireEvent.change(field, { target: { value: 'zenith' } })
  fireEvent.click(await view.findByText('Zenith Works'))
  await waitFor(() => expect(field).toHaveValue('Zenith Works'))
  expect(searchCompanies.mock.calls).toEqual([['zenith']])

  fireEvent.change(view.getByPlaceholderText('e.g. Q3 Expansion — Lighting Package'), { target: { value: 'New deal' } })
  fireEvent.submit(document.querySelector('form')!)
  await waitFor(() => expect(mockCreateCrud).toHaveBeenCalledTimes(1))
  expect(mockCreateCrud.mock.calls[0][1]).toEqual(expect.objectContaining({ companyIds: ['company-900'] }))
})

it('offers only the preloaded companies when the host passes no search', async () => {
  const view = renderDialog({})
  fireEvent.focus(await view.findByPlaceholderText('Pick a company or add new…'))
  expect(await view.findByText('Acme')).toBeInTheDocument()
})

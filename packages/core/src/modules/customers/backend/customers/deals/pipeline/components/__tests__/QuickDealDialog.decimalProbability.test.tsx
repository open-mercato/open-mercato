/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { QuickDealDialog, type QuickDealContext } from '../QuickDealDialog'

const mockCreateCrud = jest.fn(async (..._args: unknown[]) => ({ result: { id: 'new-deal' } }))
const mockFetchStructure = jest.fn(async (..._args: unknown[]) => ({ definitions: [], metadata: {} }))

jest.mock('@open-mercato/ui/backend/utils/customFieldForms', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/customFieldForms'),
  fetchCustomFieldFormStructure: (...args: unknown[]) => mockFetchStructure(...args),
}))
jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: (...args: unknown[]) => mockCreateCrud(...args),
}))
jest.mock('@open-mercato/ui/backend/fields/registry', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/fields/registry'),
  loadGeneratedFieldRegistrations: async () => {},
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }),
  usePathname: () => '/backend/customers/deals/pipeline',
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock('@open-mercato/core/modules/customers/components/detail/DealTypeField', () => ({
  DealTypeField: () => null,
}))

const PROBABILITY_ERROR = 'Prawdopodobieństwo musi być liczbą całkowitą od 0 do 100'

const context: QuickDealContext = {
  pipelineId: '11111111-1111-4111-8111-111111111111',
  pipelineName: 'Sales',
  pipelineStageId: '22222222-2222-4222-8222-222222222222',
  pipelineStageLabel: 'Qualified',
}

function renderQuickDeal() {
  return renderWithProviders(
    <QuickDealDialog
      open
      context={context}
      onClose={jest.fn()}
      onCreated={jest.fn()}
      currencies={[{ code: 'PLN', isBase: true }]}
    />,
    {
      locale: 'pl',
      dict: {
        'customers.people.detail.deals.probabilityInvalid': PROBABILITY_ERROR,
        'customers.deals.kanban.quickDeal.more': 'Więcej szczegółów',
        'customers.deals.fields.dealType': 'Typ szansy sprzedaży',
      },
    },
  )
}

function probabilityField(): HTMLElement {
  const field = document.querySelector<HTMLElement>('[data-crud-field-id="probability"]')
  if (!field) throw new Error('[internal] probability field not rendered')
  return field
}

function probabilityInput(): HTMLInputElement {
  const input = probabilityField().querySelector<HTMLInputElement>('input')
  if (!input) throw new Error('[internal] probability input not rendered')
  return input
}

describe('QuickDealDialog form-level probability validation (#9307)', () => {
  beforeEach(() => {
    mockCreateCrud.mockClear()
    mockFetchStructure.mockClear()
  })

  it.each(['7,0', '7.0', '12.0000000000000001', '12,0000000000000001', '7,5'])(
    'preserves %s without converting to an integer, shows validation error on blur and submit, and blocks create',
    async (typed) => {
      const view = renderQuickDeal()
      const titleInput = await view.findByPlaceholderText('e.g. Q3 Expansion — Lighting Package')
      const form = titleInput.closest('form')!
      await waitFor(() => expect(form).not.toHaveAttribute('aria-busy', 'true'))

      fireEvent.change(titleInput, { target: { value: 'Quick decimal deal' } })
      const more = view.getByRole('button', { name: /Więcej szczegółów/ })
      if (more.getAttribute('aria-expanded') === 'false') fireEvent.click(more)

      const input = probabilityInput()
      fireEvent.change(input, { target: { value: typed } })
      fireEvent.blur(input)

      expect(input).toHaveValue(typed)
      await waitFor(() => {
        expect(probabilityField()).toHaveTextContent(PROBABILITY_ERROR)
      })

      fireEvent.submit(form)
      await waitFor(() => {
        expect(probabilityField()).toHaveTextContent(PROBABILITY_ERROR)
      })
      expect(input).toHaveValue(typed)
      expect(mockCreateCrud).not.toHaveBeenCalled()
    },
  )

  it('parses and submits a valid whole-number probability entered as text', async () => {
    const view = renderQuickDeal()
    const titleInput = await view.findByPlaceholderText('e.g. Q3 Expansion — Lighting Package')
    const form = titleInput.closest('form')!
    await waitFor(() => expect(form).not.toHaveAttribute('aria-busy', 'true'))

    fireEvent.change(titleInput, { target: { value: 'Quick whole deal' } })
    const more = view.getByRole('button', { name: /Więcej szczegółów/ })
    if (more.getAttribute('aria-expanded') === 'false') fireEvent.click(more)

    const input = probabilityInput()
    fireEvent.change(input, { target: { value: '40' } })
    fireEvent.blur(input)

    fireEvent.submit(form)
    await waitFor(() => expect(mockCreateCrud).toHaveBeenCalledTimes(1))
    expect(mockCreateCrud).toHaveBeenCalledWith(
      'customers/deals',
      expect.objectContaining({ title: 'Quick whole deal', probability: 40 }),
      expect.any(Object),
    )
  })
})

/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import {
  registerCoreInjectionTables,
  registerCoreInjectionWidgets,
  registerEnabledModuleIds,
} from '@open-mercato/shared/modules/widgets/injection-loader'
import { DealForm } from '../DealForm'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => '/backend/customers/deals/deal-1',
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

jest.mock('@open-mercato/ui/backend/utils/customFieldForms', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/customFieldForms'),
  fetchCustomFieldFormStructure: async () => ({ fields: [], definitions: [], metadata: {} }),
}))

jest.mock('@open-mercato/ui/backend/utils/customFieldDefs', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/customFieldDefs'),
  fetchCustomFieldDefs: async () => [],
}))

jest.mock('@open-mercato/ui/backend/fields/registry', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/fields/registry'),
  loadGeneratedFieldRegistrations: async () => {},
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'),
  apiCall: jest.fn(async () => ({ ok: true, result: { items: [] } })),
}))

jest.mock('../hooks/useCurrencyDictionary', () => ({
  useCurrencyDictionary: () => ({
    data: { entries: [{ value: 'PLN', label: 'Polish Zloty' }] },
    error: null,
    isLoading: false,
    refetch: jest.fn(),
  }),
}))

jest.mock('../DealTypeField', () => ({ DealTypeField: () => null }))
jest.mock('../DealOwnerSelect', () => ({ DealOwnerSelect: () => null }))
jest.mock('../../formConfig', () => ({ DictionarySelectField: () => null }))
jest.mock('@open-mercato/core/modules/dictionaries/components/DictionaryEntrySelect', () => ({
  DictionaryEntrySelect: () => null,
}))

const PROBABILITY_ERROR = 'Prawdopodobieństwo musi być liczbą całkowitą od 0 do 100'

function renderDealEditForm(onSubmit: jest.Mock) {
  return renderWithProviders(
    <DealForm
      mode="edit"
      showAssociationsGroup={false}
      showVersionHistory={false}
      initialValues={{
        id: '11111111-1111-4111-8111-111111111111',
        title: 'Existing deal',
        probability: 25,
      }}
      onSubmit={onSubmit}
      onCancel={jest.fn()}
    />,
    {
      locale: 'pl',
      dict: {
        'customers.people.detail.deals.probabilityInvalid': PROBABILITY_ERROR,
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

describe('DealForm probability form-level validation (#9307)', () => {
  beforeEach(() => {
    registerCoreInjectionWidgets([])
    registerCoreInjectionTables([])
    registerEnabledModuleIds(['customers'])
  })

  afterEach(() => {
    registerCoreInjectionWidgets([])
    registerCoreInjectionTables([])
  })

  it.each(['7,0', '7.0', '12.0000000000000001', '12,0000000000000001', '7,5'])(
    'preserves %s through the form control, rejects it on blur and submit, and does not save',
    async (typed) => {
      const onSubmit = jest.fn(async () => undefined)
      const { container } = renderDealEditForm(onSubmit)

      const form = container.querySelector('form')!
      await waitFor(() => expect(form).not.toHaveAttribute('aria-busy', 'true'))

      const input = probabilityInput()
      await waitFor(() => expect(input).toHaveValue('25'))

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
      expect(onSubmit).not.toHaveBeenCalled()
    },
  )

  it('submits a valid whole-number probability after correcting an invalid decimal', async () => {
    const onSubmit = jest.fn(async () => undefined)
    const { container } = renderDealEditForm(onSubmit)

    const form = container.querySelector('form')!
    await waitFor(() => expect(form).not.toHaveAttribute('aria-busy', 'true'))

    const input = probabilityInput()
    await waitFor(() => expect(input).toHaveValue('25'))

    fireEvent.change(input, { target: { value: '12.0000000000000001' } })
    fireEvent.blur(input)
    await waitFor(() => {
      expect(probabilityField()).toHaveTextContent(PROBABILITY_ERROR)
    })

    fireEvent.change(input, { target: { value: '33' } })
    fireEvent.blur(input)
    await waitFor(() => {
      expect(probabilityField()).not.toHaveTextContent(PROBABILITY_ERROR)
    })

    fireEvent.submit(form)
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        base: expect.objectContaining({ title: 'Existing deal', probability: 33 }),
      }),
    )
  })
})

/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { CreateDealForm } from '../CreateDealForm'

const mockCreateCrud = jest.fn()
const mockPush = jest.fn()

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
  usePathname: () => '/backend/customers/deals/create',
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('next/link', () => {
  const ReactForMock = require('react') as typeof React
  return {
    __esModule: true,
    default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
      ReactForMock.createElement('a', { href, ...props }, children),
  }
})

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallbackOrParams?: string | Record<string, string | number>) => {
    if (key === 'customers.people.detail.deals.probabilityInvalid') {
      return 'Probability must be a whole number between 0 and 100'
    }
    return typeof fallbackOrParams === 'string' ? fallbackOrParams : key
  },
  useOptionalLocale: () => 'pl',
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: (...args: unknown[]) => mockCreateCrud(...args),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => Promise<unknown> }) =>
      operation().then((result) => ({ result })),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/utils/useCurrentUserId', () => ({ useCurrentUserId: () => '' }))

jest.mock('../../DealTypeField', () => ({ DealTypeField: () => null }))

jest.mock('../../../formConfig', () => ({ DictionarySelectField: () => null }))

jest.mock('../useDealPipelines', () => ({
  useDealPipelines: () => ({
    pipelines: [],
    stages: [],
    stagesPipelineId: null,
    stagesLoading: false,
    stagesFailed: false,
    retryStages: jest.fn(),
    loadStages: jest.fn(async () => undefined),
  }),
}))

jest.mock('../DealDetailsFields', () => {
  const ReactForMock = require('react') as typeof React
  return {
    DealDetailsFields: ({
      values,
      patch,
    }: {
      values: { title: string }
      patch: (partial: { title: string }) => void
    }) =>
      ReactForMock.createElement(
        'label',
        null,
        'Deal title',
        ReactForMock.createElement('input', {
          value: values.title,
          onChange: (event: React.ChangeEvent<HTMLInputElement>) => patch({ title: event.target.value }),
        }),
      ),
  }
})

jest.mock('../DealAssociationsField', () => ({ DealAssociationsField: () => null }))

jest.mock('../DealCustomAttributes', () => {
  const ReactForMock = require('react') as typeof React
  return {
    DealCustomAttributes: ({
      onLoaded,
    }: {
      onLoaded?: (state: { fields: unknown[]; definitions: unknown[] }) => void
    }) => {
      ReactForMock.useEffect(() => {
        onLoaded?.({ fields: [], definitions: [] })
      }, [])
      return null
    },
  }
})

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

describe('CreateDealForm probability validation (#9307)', () => {
  beforeEach(() => {
    mockCreateCrud.mockReset()
    mockCreateCrud.mockResolvedValue({ result: { id: 'deal-1' } })
    mockPush.mockReset()
  })

  it.each(['7.5', '7,5', '7.0', '7,0', '12.0000000000000001', '0.5', '0,5', '33.5', '-5', '150'])(
    'preserves %s without rewriting it, shows a validation message on blur, and blocks submit',
    async (typed) => {
      render(<CreateDealForm returnTo="/backend/customers/deals" />)
      await waitFor(() => expect(screen.getByRole('button', { name: 'Create deal' })).toBeEnabled())

      fireEvent.change(screen.getByLabelText('Deal title'), { target: { value: 'Decimal probability deal' } })
      fireEvent.click(screen.getByRole('button', { name: 'More details' }))

      const input = probabilityInput()
      fireEvent.change(input, { target: { value: typed } })
      expect(input).toHaveValue(typed)

      fireEvent.blur(input)
      expect(input).toHaveValue(typed)
      expect(input).toHaveAttribute('aria-invalid', 'true')
      expect(probabilityField()).toHaveTextContent('Probability must be a whole number between 0 and 100')

      fireEvent.click(screen.getByRole('button', { name: 'Create deal' }))
      await waitFor(() => {
        expect(probabilityField()).toHaveTextContent('Probability must be a whole number between 0 and 100')
      })
      expect(input).toHaveValue(typed)
      expect(mockCreateCrud).not.toHaveBeenCalled()
    },
  )

  it('clears the error and submits when corrected to a whole number', async () => {
    render(<CreateDealForm returnTo="/backend/customers/deals" />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create deal' })).toBeEnabled())

    fireEvent.change(screen.getByLabelText('Deal title'), { target: { value: 'Whole probability deal' } })
    fireEvent.click(screen.getByRole('button', { name: 'More details' }))

    const input = probabilityInput()
    fireEvent.change(input, { target: { value: '33.5' } })
    fireEvent.blur(input)
    expect(probabilityField()).toHaveTextContent('Probability must be a whole number between 0 and 100')

    fireEvent.change(input, { target: { value: '33' } })
    fireEvent.blur(input)
    expect(input).toHaveValue('33')
    expect(input).not.toHaveAttribute('aria-invalid')
    expect(probabilityField()).not.toHaveTextContent('Probability must be a whole number between 0 and 100')

    fireEvent.click(screen.getByRole('button', { name: 'Create deal' }))
    await waitFor(() => expect(mockCreateCrud).toHaveBeenCalledTimes(1))
    expect(mockCreateCrud).toHaveBeenCalledWith(
      'customers/deals',
      expect.objectContaining({ title: 'Whole probability deal', probability: 33 }),
      expect.any(Object),
    )
  })
})

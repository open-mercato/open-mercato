/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { QueryClient } from '@tanstack/react-query'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import DictionarySortSettings from '../DictionarySortSettings'
import { customerDictionaryQueryKey } from '../detail/hooks/useCustomerDictionary'
import { CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE } from '../../lib/dictionaries'
import en from '../../i18n/en.json'

const apiCallOrThrowMock = jest.fn()
const readApiResultOrThrowMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: (...args: unknown[]) => apiCallOrThrowMock(...args),
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrowMock(...args),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({ useOrganizationScopeVersion: () => 0 }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

const SelectContext = React.createContext<{ onValueChange?: (next: string) => void }>({})
jest.mock('@open-mercato/ui/primitives/select', () => ({
  Select: ({ onValueChange, disabled, children }: {
    onValueChange?: (next: string) => void
    disabled?: boolean
    children: React.ReactNode
  }) => (
    <SelectContext.Provider value={{ onValueChange: disabled ? undefined : onValueChange }}>
      <div data-disabled={disabled ? 'true' : undefined}>{children}</div>
    </SelectContext.Provider>
  ),
  SelectTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => {
    const { onValueChange } = React.useContext(SelectContext)
    return <button type="button" onClick={() => onValueChange?.(value)}>{children}</button>
  },
}))

beforeEach(() => {
  apiCallOrThrowMock.mockReset()
  readApiResultOrThrowMock.mockReset().mockResolvedValue({ dictionarySortModes: {} })
})

function sortSection(title: string) {
  const section = screen.getByText(title).closest('div.rounded')
  if (!(section instanceof HTMLElement)) throw new Error(`[internal] Missing ${title} sort section`)
  return section
}

function chooseSortMode(title: string, label: string) {
  fireEvent.click(Array.from(sortSection(title).querySelectorAll('button')).find((button) => button.textContent === label)!)
}

it('keeps deal types sorting read-only without a concrete organization and saves only the changed kind', async () => {
  apiCallOrThrowMock.mockResolvedValue(undefined)
  readApiResultOrThrowMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/customers/dictionaries/deal_types')) {
      throw Object.assign(new Error('Organization context is required'), { code: CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE })
    }
    return { dictionarySortModes: {} }
  })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const dealTypes = en['customers.config.dictionaries.sections.dealTypes.title']

  renderWithProviders(<DictionarySortSettings />, { dict: en, queryClient })
  await screen.findByText(dealTypes)
  await waitFor(() => expect(sortSection(dealTypes)).toHaveTextContent(en['customers.config.dictionaries.organizationRequired']))
  expect(sortSection(dealTypes).querySelector('[data-disabled="true"]')).not.toBeNull()
  chooseSortMode(dealTypes, 'Newest first')
  expect(apiCallOrThrowMock).not.toHaveBeenCalled()

  chooseSortMode(en['customers.config.dictionaries.sections.statuses.title'], 'Newest first')
  await waitFor(() => expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1))
  expect(JSON.parse(apiCallOrThrowMock.mock.calls[0][1].body)).toEqual({ dictionarySortModes: { statuses: 'created_at_desc' } })
})

it('invalidates cached deal type pickers after the sort mode changes', async () => {
  apiCallOrThrowMock.mockResolvedValue(undefined)
  const queryClient = new QueryClient()
  const pickerKey = customerDictionaryQueryKey('deal_types', 0, 'org-1')
  const statusKey = customerDictionaryQueryKey('statuses', 0)
  queryClient.setQueryData(pickerKey, { entries: [], map: {} })
  queryClient.setQueryData(statusKey, { entries: [], map: {} })

  renderWithProviders(<DictionarySortSettings />, { dict: en, queryClient })
  const section = (await screen.findByText(en['customers.config.dictionaries.sections.dealTypes.title'])).closest('div.rounded')
  if (!(section instanceof HTMLElement)) throw new Error('[internal] Missing deal types sort section')
  fireEvent.click(Array.from(section.querySelectorAll('button')).find((button) => button.textContent === 'Newest first')!)

  await waitFor(() => expect(queryClient.getQueryState(pickerKey)?.isInvalidated).toBe(true))
  expect(apiCallOrThrowMock).toHaveBeenCalledWith(
    '/api/customers/settings/dictionary-sort-modes',
    expect.objectContaining({ method: 'PATCH' }),
    expect.any(Object),
  )
  expect(queryClient.getQueryState(statusKey)?.isInvalidated).toBe(false)
})

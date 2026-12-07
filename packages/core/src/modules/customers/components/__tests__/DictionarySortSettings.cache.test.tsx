/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { QueryClient } from '@tanstack/react-query'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import DictionarySortSettings from '../DictionarySortSettings'
import { customerDictionaryQueryKey } from '../detail/hooks/useCustomerDictionary'
import en from '../../i18n/en.json'

const apiCallOrThrowMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: (...args: unknown[]) => apiCallOrThrowMock(...args),
  readApiResultOrThrow: async () => ({ dictionarySortModes: {} }),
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
  Select: ({ onValueChange, children }: { onValueChange?: (next: string) => void; children: React.ReactNode }) => (
    <SelectContext.Provider value={{ onValueChange }}><div>{children}</div></SelectContext.Provider>
  ),
  SelectTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => {
    const { onValueChange } = React.useContext(SelectContext)
    return <button type="button" onClick={() => onValueChange?.(value)}>{children}</button>
  },
}))

it('invalidates cached deal type pickers after the sort mode changes', async () => {
  apiCallOrThrowMock.mockResolvedValue(undefined)
  const queryClient = new QueryClient()
  const pickerKey = customerDictionaryQueryKey('deal_types', 0)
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

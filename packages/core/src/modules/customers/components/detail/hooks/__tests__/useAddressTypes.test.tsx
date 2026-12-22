/** @jest-environment jsdom */
import * as React from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { useAddressTypes } from '../useAddressTypes'

const mockRead = jest.fn()
const mockWrite = jest.fn()
let mockLocale = 'en'
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useOptionalLocale: () => mockLocale }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: (...args: unknown[]) => mockRead(...args),
  apiCall: (...args: unknown[]) => mockWrite(...args),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

it('refreshes one active address dictionary per action, preserves locale and skips disabled or failed writes', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  mockRead.mockResolvedValue({ items: [{ id: 'one', value: 'home', label: 'Home' }] })
  const { result, rerender } = renderHook((enabled) => useAddressTypes((key) => key, enabled), {
    initialProps: true,
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  })
  await waitFor(() => expect(result.current.map.get('home')).toBe('Home'))
  await act(() => result.current.refresh())
  expect(mockRead).toHaveBeenCalledTimes(2)
  mockWrite.mockResolvedValueOnce({ ok: true })
  await act(() => result.current.createType('work'))
  expect(mockRead).toHaveBeenCalledTimes(3)
  mockWrite.mockResolvedValueOnce({ ok: false, result: { error: 'failed' } })
  await act(() => result.current.createType('office'))
  expect(result.current.error).toEqual('failed')
  expect(mockRead).toHaveBeenCalledTimes(3)
  mockLocale = 'pl'
  rerender(true)
  await waitFor(() => expect(mockRead).toHaveBeenCalledTimes(4))
  expect(mockRead.mock.calls[3][0]).toBe('/api/customers/dictionaries/address-types?locale=pl')
  rerender(false)
  await act(() => result.current.refresh())
  await act(() => result.current.createType('test'))
  expect(mockRead).toHaveBeenCalledTimes(4)
  expect(mockWrite).toHaveBeenCalledTimes(2)
})

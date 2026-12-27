/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { ensureCurrencyDictionary, useCurrencyDictionary } from '../useCurrencyDictionary'

const readApiResultOrThrow = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrow(...args),
}))

describe('useCurrencyDictionary organization scope', () => {
  let client: QueryClient
  const wrapper = ({ children }: React.PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )

  beforeEach(() => {
    readApiResultOrThrow.mockReset()
    client = new QueryClient()
  })
  afterEach(() => client.clear())

  it('shares a preload with the hook and isolates a reused query client across switches', async () => {
    emitOrganizationScopeChanged({ organizationId: 'preload-a', tenantId: 'tenant-a' })
    readApiResultOrThrow.mockResolvedValueOnce({ id: 'first', entries: [] })
    await ensureCurrencyDictionary(client)
    const { result, unmount } = renderHook(() => useCurrencyDictionary(), { wrapper })
    expect(result.current.data?.id).toBe('first')
    unmount()

    emitOrganizationScopeChanged({ organizationId: 'preload-b', tenantId: 'tenant-a' })
    readApiResultOrThrow.mockResolvedValueOnce({ id: 'second', entries: [] })
    await expect(ensureCurrencyDictionary(client)).resolves.toMatchObject({ id: 'second' })
    expect(readApiResultOrThrow).toHaveBeenCalledTimes(2)
  })

  it('fetches the dictionary again after the organization changes', async () => {
    readApiResultOrThrow.mockResolvedValueOnce({ id: 'dict-a', entries: [{ value: 'eur', label: 'Euro' }] })
    readApiResultOrThrow.mockResolvedValueOnce({ id: 'dict-b', entries: [{ value: 'pln', label: 'Zloty' }] })

    act(() => {
      emitOrganizationScopeChanged({ organizationId: 'org-a', tenantId: 'tenant-a' })
    })
    const { result } = renderHook(() => useCurrencyDictionary(), { wrapper })
    await waitFor(() => expect(result.current.data?.id).toBe('dict-a'))

    act(() => {
      emitOrganizationScopeChanged({ organizationId: 'org-b', tenantId: 'tenant-a' })
    })
    await waitFor(() => expect(result.current.data?.id).toBe('dict-b'))
    expect(result.current.data?.entries.map((entry) => entry.value)).toEqual(['PLN'])
    expect(readApiResultOrThrow).toHaveBeenCalledTimes(2)
  })

  it('shares reads between consumers and reloads a dictionary after eviction', async () => {
    readApiResultOrThrow.mockResolvedValue({ id: 'eur', entries: [{ value: 'eur' }] })
    const first = renderHook(() => [useCurrencyDictionary(), useCurrencyDictionary()], { wrapper })
    await waitFor(() => expect(first.result.current.every(({ data }) => data?.id === 'eur')).toBe(true))
    expect(readApiResultOrThrow).toHaveBeenCalledTimes(1)
    first.unmount()
    client.removeQueries()

    const { result } = renderHook(() => useCurrencyDictionary(), { wrapper })
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(result.current.data?.entries[0].value).toBe('EUR')
    expect(readApiResultOrThrow).toHaveBeenCalledTimes(2)
  })

  it('skips disabled reads and recovers after a rejection through explicit retry', async () => {
    readApiResultOrThrow.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ id: 'usd', entries: [] })
    const { result, rerender } = renderHook((enabled) => useCurrencyDictionary(enabled), { wrapper, initialProps: false })
    expect(result.current.isLoading).toBe(false)
    expect(readApiResultOrThrow).not.toHaveBeenCalled()
    rerender(true)
    await waitFor(() => expect(result.current.isError).toBe(true))
    await act(async () => { await result.current.refetch() })
    await waitFor(() => expect(result.current.data?.id).toBe('usd'))
    expect(result.current.error).toBeNull()
  })
})

/**
 * @jest-environment jsdom
 */

import { QueryClient } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { ensureCurrencyDictionary, useCurrencyDictionary } from '../useCurrencyDictionary'

const readApiResultOrThrow = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrow(...args),
}))

describe('useCurrencyDictionary organization scope', () => {
  beforeEach(() => { readApiResultOrThrow.mockReset() })

  it('shares a preload with the hook and isolates a reused query client across switches', async () => {
    const client = new QueryClient()
    emitOrganizationScopeChanged({ organizationId: 'preload-a', tenantId: 'tenant-a' })
    readApiResultOrThrow.mockResolvedValueOnce({ id: 'first', entries: [] })
    await ensureCurrencyDictionary(client)
    const { result, unmount } = renderHook(() => useCurrencyDictionary())
    expect(result.current.data?.id).toBe('first')
    unmount()

    emitOrganizationScopeChanged({ organizationId: 'preload-b', tenantId: 'tenant-a' })
    readApiResultOrThrow.mockResolvedValueOnce({ id: 'second', entries: [] })
    await expect(ensureCurrencyDictionary(client)).resolves.toMatchObject({ id: 'second' })
    expect(readApiResultOrThrow).toHaveBeenCalledTimes(2)
    client.clear()
  })

  it('fetches the dictionary again after the organization changes', async () => {
    readApiResultOrThrow.mockResolvedValueOnce({ id: 'dict-a', entries: [{ value: 'eur', label: 'Euro' }] })
    readApiResultOrThrow.mockResolvedValueOnce({ id: 'dict-b', entries: [{ value: 'pln', label: 'Zloty' }] })

    act(() => {
      emitOrganizationScopeChanged({ organizationId: 'org-a', tenantId: 'tenant-a' })
    })
    const { result } = renderHook(() => useCurrencyDictionary())
    await waitFor(() => expect(result.current.data?.id).toBe('dict-a'))

    act(() => {
      emitOrganizationScopeChanged({ organizationId: 'org-b', tenantId: 'tenant-a' })
    })
    await waitFor(() => expect(result.current.data?.id).toBe('dict-b'))
    expect(result.current.data?.entries.map((entry) => entry.value)).toEqual(['PLN'])
    expect(readApiResultOrThrow).toHaveBeenCalledTimes(2)
  })
})

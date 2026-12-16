/**
 * @jest-environment jsdom
 */

import { act, renderHook, waitFor } from '@testing-library/react'
import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useCurrencyDictionary } from '../useCurrencyDictionary'

const readApiResultOrThrow = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrow(...args),
}))

describe('useCurrencyDictionary organization scope', () => {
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

/** @jest-environment jsdom */
import { renderHook, waitFor } from '@testing-library/react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useDefinitionWriteAccess } from '../useDefinitionWriteAccess'

let mockScope = 1
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => mockScope,
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))

it('discards the previous grant immediately on a scope or action change', async () => {
  const request = apiCall as jest.Mock
  request.mockResolvedValueOnce({ ok: true, result: { granted: ['workflows.definitions.edit'] } })
  const { result, rerender } = renderHook((editing) => useDefinitionWriteAccess(editing), { initialProps: true })
  await waitFor(() => expect(result.current).toBe(true))
  request.mockResolvedValueOnce({ ok: true, result: { granted: ['workflows.definitions.edit'] } })
  rerender(false)
  expect(result.current).toBeNull()
  await waitFor(() => expect(result.current).toBe(false))
  request.mockRejectedValueOnce(new Error('offline'))
  mockScope++
  rerender(false)
  expect(result.current).toBeNull()
  await waitFor(() => expect(result.current).toBe(false))
  expect(JSON.parse(request.mock.calls[2][1].body).features).toEqual(['workflows.definitions.create'])
})

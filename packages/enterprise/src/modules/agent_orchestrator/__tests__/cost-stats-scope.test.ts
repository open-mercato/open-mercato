/** @jest-environment jsdom */

import { act, renderHook, waitFor } from '@testing-library/react'
import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useCostStats } from '../components/costs/costStatsView'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))

it('hides previous costs on an organization switch and ignores late responses', async () => {
  const requests: Array<(response: unknown) => void> = []
  const mockApiCall = apiCall as jest.Mock
  mockApiCall.mockImplementation(() => new Promise((resolve) => requests.push(resolve)))
  const switchTo = (organizationId: string) =>
    act(() => emitOrganizationScopeChanged({ tenantId: 'tenant', organizationId }))

  switchTo('first')
  const { result } = renderHook(() => useCostStats({ window: '30d', groupBy: 'agent' }))
  requests[0]({ ok: true, result: { rows: ['first'] } })
  await waitFor(() => expect(result.current.data).toEqual({ rows: ['first'] }))

  switchTo('second')
  expect(result.current.data).toBeNull()
  expect(result.current.loading).toBe(true)
  switchTo('third')
  expect(requests).toHaveLength(3)
  await act(async () => requests[2]({ ok: true, result: { rows: ['third'] } }))
  await act(async () => requests[1]({ ok: true, result: { rows: ['second'] } }))
  expect(result.current.data).toEqual({ rows: ['third'] })
})

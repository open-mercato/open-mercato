/** @jest-environment jsdom */
import * as React from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { useComposeSenderOptions } from '../useComposeSenderOptions'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ reportTelemetryError: jest.fn() }))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({ useOrganizationScopeVersion: () => 0 }))

function renderOptions(enabled = true) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  return renderHook(() => useComposeSenderOptions(enabled), {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  })
}

beforeEach(() => jest.clearAllMocks())
afterEach(cleanup)

it('loads sender options from the messages-owned endpoint', async () => {
  const items = [
    { id: 'channel-1', label: 'Primary mailbox', description: 'owner@example.com', isDefault: true, supportsAttachments: true },
  ]
  jest.mocked(apiCall).mockResolvedValue({
    ok: true, status: 200, result: { items }, response: new Response(null, { status: 200 }), cacheStatus: null,
  })
  const { result } = renderOptions()

  await waitFor(() => expect(result.current).toEqual(items))
  expect(apiCall).toHaveBeenCalledWith('/api/messages/sender-options', {
    method: 'GET',
    headers: { 'x-om-forbidden-redirect': '0', 'x-om-unauthorized-redirect': '0' },
  })
})

it('reports an unexpected lookup failure while preserving the empty sender fallback', async () => {
  const error = new Error('[internal] Mailbox lookup unavailable')
  jest.mocked(apiCall).mockRejectedValue(error)
  const { result } = renderOptions()

  await waitFor(() => expect(result.current).toEqual([]))
  expect(reportTelemetryError).toHaveBeenCalledWith(error, {
    module: 'messages', code: 'messages.compose_sender_options_failed',
  })
})

it.each([403, 404])('preserves the empty fallback for an expected HTTP %s', async (status) => {
  jest.mocked(apiCall).mockResolvedValue({
    ok: false, status, result: null, response: new Response(null, { status }), cacheStatus: null,
  })
  const { result } = renderOptions()

  await waitFor(() => expect(result.current).toEqual([]))
  expect(reportTelemetryError).not.toHaveBeenCalled()
})

it('does not fetch or report when sender options are disabled', () => {
  const { result } = renderOptions(false)

  expect(result.current).toBeUndefined()
  expect(apiCall).not.toHaveBeenCalled()
  expect(reportTelemetryError).not.toHaveBeenCalled()
})

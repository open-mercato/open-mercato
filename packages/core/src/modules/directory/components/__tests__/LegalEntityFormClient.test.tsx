/** @jest-environment jsdom */
import * as React from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { LegalEntityFormClient } from '../LegalEntityFormClient'

const mockReadApiResultOrThrow = jest.fn()
const mockApiCallOrThrow = jest.fn()
const mockWithScopedApiRequestHeaders = jest.fn((_headers: unknown, fn: () => unknown) => fn())
const mockFlash = jest.fn()
const mockSurfaceRecordConflict = jest.fn(() => false)

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
  apiCallOrThrow: (...args: unknown[]) => mockApiCallOrThrow(...args),
  withScopedApiRequestHeaders: (headers: unknown, fn: () => unknown) =>
    mockWithScopedApiRequestHeaders(headers, fn),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => mockFlash(...args),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: (...args: unknown[]) => mockSurfaceRecordConflict(...args),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
  }),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
}))

describe('LegalEntityFormClient', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('loads existing identity, shows source chip, and submits with optimistic lock header', async () => {
    mockReadApiResultOrThrow.mockResolvedValue({
      identity: {
        name: 'Acme GmbH',
        email: 'privacy@acme.example',
        address: 'Berlin',
        registration: 'HRB 123',
      },
      source: 'tenant',
      updatedAt: '2026-12-10T10:00:00.000Z',
      scope: 'tenant',
      canManageInstance: false,
    })
    mockApiCallOrThrow.mockResolvedValue({
      identity: { name: 'Acme Updated GmbH', email: 'privacy@acme.example' },
      source: 'tenant',
      updatedAt: '2026-12-12T10:00:00.000Z',
      scope: 'tenant',
      canManageInstance: false,
    })

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <LegalEntityFormClient />
      </QueryClientProvider>,
    )

    const nameInput = await screen.findByLabelText('Legal name')
    expect((nameInput as HTMLInputElement).value).toBe('Acme GmbH')
    expect(screen.getByText('Tenant')).toBeTruthy()

    fireEvent.change(nameInput, { target: { value: 'Acme Updated GmbH' } })
    fireEvent.click(screen.getByRole('button', { name: /save legal entity/i }))

    await waitFor(() => expect(mockApiCallOrThrow).toHaveBeenCalledTimes(1))
    expect(mockWithScopedApiRequestHeaders).toHaveBeenCalledWith(
      expect.objectContaining({
        'x-om-ext-optimistic-lock-expected-updated-at': '2026-12-10T10:00:00.000Z',
      }),
      expect.any(Function),
    )
    expect(mockFlash).toHaveBeenCalledWith('Legal entity identity saved.', 'success')
  })
})

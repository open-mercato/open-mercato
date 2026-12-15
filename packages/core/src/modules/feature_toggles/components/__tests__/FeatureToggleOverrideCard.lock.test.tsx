/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { FeatureToggleOverrideCard } from '../FeatureToggleOverrideCard'

const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'
const TOGGLE_ID = '123e4567-e89b-12d3-a456-426614174090'
const TENANT_ID = '123e4567-e89b-12d3-a456-426614174001'
const OVERRIDE_ID = '123e4567-e89b-12d3-a456-426614174099'
const LOADED_VERSION = '2026-12-05T09:00:00.000Z'
const SAVED_VERSION = '2026-12-05T10:00:00.000Z'

type ApiResult = { ok: boolean; result: unknown; response: { status: number } }

const mockApiCall = jest.fn<Promise<ApiResult>, [string, RequestInit?]>()
const mockScopedHeaders: Array<Record<string, string>> = []

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (url: string, init?: RequestInit) => mockApiCall(url, init),
  withScopedApiRequestHeaders: async (headers: Record<string, string>, run: () => Promise<unknown>) => {
    mockScopedHeaders.push(headers)
    return run()
  },
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: jest.fn() }))
jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({ raiseCrudError: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string) => fallback ?? key,
}))
jest.mock('@open-mercato/ui', () => ({
  DataLoader: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
jest.mock('../overrideFormConfig', () => ({
  createOverrideFieldDefinitions: () => [],
  createOverrideFormGroups: () => [],
}))
jest.mock('../LocaleNumberInput', () => ({ assertNumberInputParsed: jest.fn() }))
jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: ({ onSubmit }: { onSubmit: (values: Record<string, unknown>) => Promise<void> }) => (
    <button
      type="button"
      onClick={() => {
        void onSubmit({ isOverride: true, overrideValue: true, toggleType: 'boolean' })
      }}
    >
      save-override
    </button>
  ),
}))

function overrideResponse(updatedAt: string | null) {
  return {
    id: updatedAt ? OVERRIDE_ID : '',
    value: true,
    tenantName: 'Acme',
    tenantId: TENANT_ID,
    toggleType: 'boolean',
    updatedAt,
  }
}

function mockServer(initialVersion: string | null) {
  let getCalls = 0
  mockApiCall.mockImplementation(async (_url, init) => {
    if (init?.method === 'PUT') {
      return { ok: true, result: { ok: true, overrideToggleId: OVERRIDE_ID, updatedAt: SAVED_VERSION }, response: { status: 200 } }
    }
    getCalls += 1
    if (getCalls > 1) return new Promise<ApiResult>(() => {})
    return { ok: true, result: overrideResponse(initialVersion), response: { status: 200 } }
  })
}

function renderCard() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <FeatureToggleOverrideCard toggleId={TOGGLE_ID} />
    </QueryClientProvider>,
  )
}

describe('FeatureToggleOverrideCard — reserved not-yet-saved version', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
    mockScopedHeaders.length = 0
  })

  it('sends the reserved version while no override exists', async () => {
    mockServer(null)
    renderCard()
    fireEvent.click(await screen.findByText('save-override'))
    await waitFor(() => expect(mockScopedHeaders).toHaveLength(1))
    expect(mockScopedHeaders[0]).toEqual({ [LOCK_HEADER]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION })
  })

  it('sends the loaded version when an override exists', async () => {
    mockServer(LOADED_VERSION)
    renderCard()
    fireEvent.click(await screen.findByText('save-override'))
    await waitFor(() => expect(mockScopedHeaders).toHaveLength(1))
    expect(mockScopedHeaders[0]).toEqual({ [LOCK_HEADER]: LOADED_VERSION })
  })

  it('sends the saved version on the next save, before the refetch completes', async () => {
    mockServer(null)
    renderCard()
    fireEvent.click(await screen.findByText('save-override'))
    await waitFor(() => expect(mockApiCall.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1))
    await waitFor(() => expect(mockApiCall.mock.calls.filter(([, init]) => !init?.method)).toHaveLength(2))
    fireEvent.click(screen.getByText('save-override'))
    await waitFor(() => expect(mockScopedHeaders).toHaveLength(2))
    expect(mockScopedHeaders[1]).toEqual({ [LOCK_HEADER]: SAVED_VERSION })
  })
})

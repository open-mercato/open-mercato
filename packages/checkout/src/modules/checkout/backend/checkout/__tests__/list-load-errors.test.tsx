/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, render, waitFor } from '@testing-library/react'
import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'

if (typeof globalThis.Response === 'undefined') {
  Object.defineProperty(globalThis, 'Response', { value: class ResponseStub {}, configurable: true })
}

const mockFlash = jest.fn()
const mockReadApiResult = jest.fn()
const mockDataTable = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string, fallback?: string) => fallback ?? key
  return {
    useT: () => translate,
    useLocale: () => 'en',
  }
})
jest.mock('next/link', () => ({ __esModule: true, default: () => null }))
jest.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }))
jest.mock('lucide-react', () => ({ Plus: () => null }))
jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: React.PropsWithChildren) => children,
  PageBody: ({ children }: React.PropsWithChildren) => children,
}))
jest.mock('@open-mercato/ui/primitives/button', () => ({ Button: () => null }))
jest.mock('@open-mercato/ui/primitives/badge', () => ({ Badge: () => null }))
jest.mock('@open-mercato/ui/backend/filters/ListEmptyState', () => ({ ListEmptyState: () => null }))
jest.mock('@open-mercato/ui/backend/RowActions', () => ({ RowActions: () => null }))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: (props: { isLoading?: boolean; data?: unknown[]; error?: unknown }) => {
    mockDataTable(props)
    return null
  },
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => mockFlash(...args),
}))
jest.mock('@open-mercato/ui/backend/hooks/useUrlSearchState', () => ({
  useUrlSearchState: () => ['', jest.fn()],
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: jest.fn() }),
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(async () => ({ ok: true, result: { items: [] } })),
  apiCallOrThrow: jest.fn(),
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResult(...args),
}))

import CheckoutPayLinksPage from '../pay-links/page'
import CheckoutTemplatesPage from '../templates/page'
import CheckoutTransactionsPage from '../transactions/page'

const selectionInvalidMessage = 'Your selected organization is no longer available. Please re-select an organization and try again.'

function lastDataTableProps(): { isLoading?: boolean; data?: unknown[]; error?: unknown } {
  const calls = mockDataTable.mock.calls
  return calls[calls.length - 1]?.[0] ?? {}
}

const pages: Array<[string, React.ComponentType, string, string]> = [
  ['pay links', CheckoutPayLinksPage, '/api/checkout/links', 'checkout.admin.payLinks.flash.loadError'],
  ['templates', CheckoutTemplatesPage, '/api/checkout/templates', 'checkout.admin.templates.flash.loadError'],
  ['transactions', CheckoutTransactionsPage, '/api/checkout/transactions', 'checkout.admin.transactions.flash.loadError'],
]

describe.each(pages)('checkout %s list load errors', (_name, PageComponent, endpoint, fallbackKey) => {
  let organizationCounter = 0

  beforeEach(() => {
    jest.clearAllMocks()
  })

  function listCalls(): unknown[][] {
    return mockReadApiResult.mock.calls.filter(([url]) => typeof url === 'string' && url.startsWith(`${endpoint}?`))
  }

  it('stops loading and shows the server message when the selected organization is rejected', async () => {
    mockReadApiResult.mockRejectedValue(new Error(selectionInvalidMessage))

    render(<PageComponent />)

    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith(selectionInvalidMessage, 'error'))
    await waitFor(() => expect(lastDataTableProps().isLoading).toBe(false))
    expect(lastDataTableProps().data).toEqual([])
    expect(lastDataTableProps().error).toBe(selectionInvalidMessage)
  })

  it('falls back to the translated list error when the failure carries no message', async () => {
    mockReadApiResult.mockRejectedValue({})

    render(<PageComponent />)

    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith(fallbackKey, 'error'))
    await waitFor(() => expect(lastDataTableProps().isLoading).toBe(false))
    expect(lastDataTableProps().error).toBe(fallbackKey)
  })

  it('reloads the list when the organization scope changes', async () => {
    mockReadApiResult.mockRejectedValueOnce(new Error(selectionInvalidMessage))
    mockReadApiResult.mockResolvedValue({ items: [{ id: 'row-1', name: 'Row' }], total: 1, totalPages: 1 })

    render(<PageComponent />)
    await waitFor(() => expect(lastDataTableProps().isLoading).toBe(false))
    expect(listCalls()).toHaveLength(1)

    organizationCounter += 1
    act(() => {
      emitOrganizationScopeChanged({ organizationId: `org-${_name}-${organizationCounter}`, tenantId: 'tenant-1' })
    })

    await waitFor(() => expect(listCalls()).toHaveLength(2))
    await waitFor(() => expect(lastDataTableProps().data).toHaveLength(1))
    expect(lastDataTableProps().isLoading).toBe(false)
    expect(lastDataTableProps().error).toBeNull()
  })
})

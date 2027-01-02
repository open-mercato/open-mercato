/** @jest-environment jsdom */

import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import EudrProductMappingsPage from '../page'

type ProductMappingRowStub = {
  id: string
  productId: string
  productSnapshot: { name: string; sku: string } | null
  commodity: string
  hsCode: string | null
  isInScope: boolean
  notes: string | null
  createdAt: string
  updatedAt: string
}

const mockApiCall = jest.fn()
const mockRunMutation = jest.fn()
const mockConfirm = jest.fn(async () => true)
const mockFlash = jest.fn()

const messages: Record<string, string> = {
  'eudr.errors.productMappingNotFound': 'Product mapping not found.',
  'eudr.productMappings.list.deleteError': 'Could not delete the product mapping.',
  'eudr.productMappings.list.deleteSuccess': 'Product mapping deleted.',
  'eudr.productMappings.list.actions.delete': 'Delete',
  'eudr.productMappings.list.actions.edit': 'Edit',
}

function mappingRow(id: string): ProductMappingRowStub {
  return {
    id,
    productId: `product-${id}`,
    productSnapshot: { name: `Product ${id}`, sku: `SKU-${id}` },
    commodity: 'coffee',
    hsCode: null,
    isInScope: true,
    notes: null,
    createdAt: '2026-08-01T10:00:00.000Z',
    updatedAt: '2026-08-01T10:00:00.000Z',
  }
}

jest.mock('next/navigation', () => ({
  usePathname: () => '/backend',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a {...props}>{children}</a>
  ),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({
    data,
    rowActions,
  }: {
    data?: ProductMappingRowStub[]
    rowActions?: (row: ProductMappingRowStub) => React.ReactNode
  }) => (
    <div>
      {(data ?? []).map((row) => (
        <div key={row.id} data-testid={`row-${row.id}`}>
          {row.productSnapshot?.name}
          {rowActions?.(row)}
        </div>
      ))}
    </div>
  ),
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: { items: Array<{ id?: string; label: string; onSelect?: () => void }> }) => (
    <>
      {items.map((item) => (
        <button key={item.id} type="button" data-testid={`action-${item.id}`} onClick={item.onSelect}>
          {item.label}
        </button>
      ))}
    </>
  ),
}))

jest.mock('@open-mercato/ui/backend/filters/ListEmptyState', () => ({
  ListEmptyState: () => null,
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: (...args: unknown[]) => mockRunMutation(...args),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: () => mockConfirm(),
    ConfirmDialogElement: null,
  }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  withScopedApiRequestHeaders: (_headers: unknown, operation: () => unknown) => operation(),
}))

jest.mock('@open-mercato/ui/backend/utils/optimisticLock', () => ({
  buildOptimisticLockHeader: jest.fn(() => ({})),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => mockFlash(...args),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: jest.fn(() => false),
}))

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

jest.mock('../../../../components/MappingSuggestionsDialog', () => ({
  MappingSuggestionsDialog: () => null,
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 1,
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string) => messages[key] ?? key
  return { useLocale: () => 'en', useT: () => translate }
})

async function renderListWith(rows: ProductMappingRowStub[]): Promise<void> {
  mockApiCall.mockResolvedValue({
    ok: true,
    result: { items: rows, total: rows.length, totalPages: 1 },
  })
  render(<EudrProductMappingsPage />)
  await waitFor(() => expect(screen.getByTestId(`row-${rows[0].id}`)).toBeTruthy())
}

describe('EUDR product mappings list', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockConfirm.mockResolvedValue(true)
  })

  it('names the reason when a delete is rejected instead of showing generic copy', async () => {
    mockRunMutation.mockRejectedValue(
      Object.assign(new Error('[internal] eudr product mapping delete failed'), {
        status: 404,
        error: 'eudr.errors.productMappingNotFound',
      }),
    )

    await renderListWith([mappingRow('mapping-1')])
    const loadsBeforeDelete = mockApiCall.mock.calls.length
    fireEvent.click(screen.getByTestId('action-delete'))

    await waitFor(() => expect(mockFlash).toHaveBeenCalled())
    expect(mockFlash).toHaveBeenCalledWith('Product mapping not found.', 'error')
    await waitFor(() => expect(mockApiCall.mock.calls.length).toBeGreaterThan(loadsBeforeDelete))
  })

  it('falls back to the generic copy when the failure carries no reason', async () => {
    mockRunMutation.mockRejectedValue(new Error('Failed to fetch'))

    await renderListWith([mappingRow('mapping-1')])
    fireEvent.click(screen.getByTestId('action-delete'))

    await waitFor(() => expect(mockFlash).toHaveBeenCalled())
    expect(mockFlash).toHaveBeenCalledWith('Could not delete the product mapping.', 'error')
  })

  it('falls back to the generic copy for an unmapped server token', async () => {
    mockRunMutation.mockRejectedValue(
      Object.assign(new Error('[internal] eudr product mapping delete failed'), {
        status: 400,
        error: 'eudr.errors.somethingUnmapped',
      }),
    )

    await renderListWith([mappingRow('mapping-1')])
    fireEvent.click(screen.getByTestId('action-delete'))

    await waitFor(() => expect(mockFlash).toHaveBeenCalled())
    expect(mockFlash).toHaveBeenCalledWith('Could not delete the product mapping.', 'error')
  })
})

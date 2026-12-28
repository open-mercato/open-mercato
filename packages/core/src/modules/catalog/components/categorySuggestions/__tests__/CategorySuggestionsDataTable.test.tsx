/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { extensionPoints } from '../../../extension-points'

let capturedPerspective: { tableId?: string } | undefined

jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual('@tanstack/react-query'),
  useQuery: () => ({
    data: { items: [], total: 0, totalPages: 1 },
    isLoading: false,
    isError: false,
    error: null,
    refetch: jest.fn(),
  }),
  useQueryClient: () => ({
    invalidateQueries: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ perspective }: { perspective?: { tableId?: string } }) => {
    capturedPerspective = perspective
    return <div data-testid="category-suggestions-table" data-table-id={perspective?.tableId ?? ''} />
  },
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  readApiResultOrThrow: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

import CategorySuggestionsDataTable from '../CategorySuggestionsDataTable'

describe('CategorySuggestionsDataTable extension point (#11671)', () => {
  beforeEach(() => {
    capturedPerspective = undefined
  })

  it('passes perspective.tableId matching catalog.extensionPoints.hosts.categorySuggestionsTable', () => {
    expect(extensionPoints.hosts.categorySuggestionsTable.tableId).toBe('catalog.category-suggestions.list')
    expect(extensionPoints.hosts.priceKindsTable.tableId).toBe('catalog.price-kinds.list')

    const { getByTestId } = renderWithProviders(<CategorySuggestionsDataTable />)
    expect(capturedPerspective).toEqual({ tableId: 'catalog.category-suggestions.list' })
    expect(getByTestId('category-suggestions-table')).toHaveAttribute('data-table-id', 'catalog.category-suggestions.list')
  })
})

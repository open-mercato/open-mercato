/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ImportInventoryDialog } from '../ImportInventoryDialog'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'

const mockTranslate = (key: string, fallback?: string, values?: Record<string, unknown>) => {
  if (!fallback) return key
  return Object.entries(values ?? {}).reduce(
    (current, [name, value]) => current.replace(new RegExp(`\\{${name}\\}`, 'g'), String(value)),
    fallback,
  )
}

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

const mockApiCall = apiCall as jest.MockedFunction<typeof apiCall>

function renderDialog() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ImportInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={{
          organizationId: '22222222-2222-4222-8222-222222222222',
          tenantId: '11111111-1111-4111-8111-111111111111',
          userId: '33333333-3333-4333-8333-333333333333',
          scopeReady: true,
        }}
      />
    </QueryClientProvider>,
  )
}

describe('ImportInventoryDialog duplicate CSV headers', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('shows Column N labels and duplicate-target error, blocks Next and Cmd+Enter until resolved, and resets on Auto-map', async () => {
    renderDialog()
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    expect(fileInput).toBeTruthy()
    const file = new File(
      ['warehouse_code,location_code,sku,quantity,quantity\nWH,A,X,4,40\n'],
      'dup.csv',
      { type: 'text/csv' },
    )
    Object.defineProperty(file, 'text', {
      value: async () => 'warehouse_code,location_code,sku,quantity,quantity\nWH,A,X,4,40\n',
    })

    fireEvent.change(fileInput, { target: { files: [file] } })
    await waitFor(() => expect(screen.getByText('dup.csv')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => expect(screen.getByText('Column 4')).toBeTruthy())
    expect(screen.getByText('Column 5')).toBeTruthy()
    expect(screen.getByText(/Multiple columns are mapped to the same field/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()

    // Cmd+Enter must not trigger validation while duplicate targets remain.
    const dialog = screen.getByRole('dialog')
    fireEvent.keyDown(dialog, { key: 'Enter', metaKey: true })
    expect(mockApiCall).not.toHaveBeenCalled()

    // Auto-map preserves duplicate detections and clears validation state cleanly.
    fireEvent.click(screen.getByRole('button', { name: 'Auto-map' }))
    expect(screen.getByText(/Multiple columns are mapped to the same field/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
  })
})

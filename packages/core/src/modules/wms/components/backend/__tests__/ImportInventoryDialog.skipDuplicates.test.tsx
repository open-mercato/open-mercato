/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { ImportInventoryDialog } from '../ImportInventoryDialog'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const t = (key: string, fallback?: string, params?: Record<string, unknown>) =>
    (fallback ?? key).replace(/\{(\w+)\}/g, (match, name) => String(params?.[name] ?? match))
  return { useT: () => t }
})

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({
  raiseCrudError: jest.fn(),
}))

const mockImportJob = jest.fn((): { isError: boolean; data: unknown } => ({ isError: false, data: undefined }))

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => mockImportJob(),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}))

const resolved = (rowNumber: number, delta: number) => ({
  rowNumber,
  warehouseId: 'warehouse-1',
  locationId: 'location-1',
  catalogVariantId: 'variant-1',
  quantity: 1,
  delta,
  currentOnHand: 0,
})

const access = {
  loading: false,
  organizationId: 'org-1',
  tenantId: 'tenant-1',
  userId: 'user-1',
  scopeReady: true,
  canImport: true,
} as unknown as React.ComponentProps<typeof ImportInventoryDialog>['access']

describe('ImportInventoryDialog skipped duplicates', () => {
  it('does not send skipped duplicate rows to apply and still reports them as skipped', async () => {
    const apiCallMock = apiCall as jest.Mock
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/validate')) {
        return {
          ok: true,
          result: {
            ok: true,
            importBatchId: 'batch-1',
            summary: { totalRows: 2, validRows: 1, errorRows: 0, warningRows: 0, skipRows: 1 },
            rows: [
              { rowNumber: 1, status: 'valid', errors: [], warnings: [], input: {}, resolved: resolved(1, 1) },
              {
                rowNumber: 2,
                status: 'skip',
                errors: [],
                warnings: ['duplicate_row', 'duplicate_of_row_1'],
                input: {},
                resolved: resolved(2, 0),
              },
            ],
          },
        }
      }
      return { ok: true, result: { ok: true, summary: { applied: 1, skipped: 0, failed: 0 } } }
    })

    render(<ImportInventoryDialog open onOpenChange={jest.fn()} access={access} />)

    const csv = 'warehouse_code,location_code,sku,quantity\nW1,L1,SKU-1,1\nW1,L1,SKU-1,1\n'
    const file = new File([csv], 'duplicates.csv', { type: 'text/csv' })
    Object.defineProperty(file, 'text', { value: async () => csv })
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [file] } })

    await screen.findByText(/duplicates\.csv/)
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByText('Step 2 of 3 · Map CSV columns to fields')
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Import 1 rows' }))

    await waitFor(() => expect(flash).toHaveBeenCalledWith('Import finished (1 applied, 1 skipped).', 'success'))
    const applyCall = apiCallMock.mock.calls.find(([url]) => url.endsWith('/apply'))
    const body = JSON.parse(applyCall![1].body)
    expect(body.rows.map((row: { rowNumber: number }) => row.rowNumber)).toEqual([1])
  })

  it('queues a large selection and displays its saved row failures', async () => {
    const apiCallMock = apiCall as jest.Mock
    apiCallMock.mockClear()
    mockImportJob.mockClear()
    const rows = Array.from({ length: 100 }, (_, index) => ({
      rowNumber: index + 1,
      status: 'valid',
      errors: [],
      warnings: [],
      resolved: resolved(index + 1, 1),
    }))
    apiCallMock.mockImplementation(async (url: string) => url.endsWith('/validate')
      ? { ok: true, result: { ok: true, importBatchId: 'batch-2', rows } }
      : { ok: true, status: 202, result: { ok: true, progressJobId: 'job-2' } })

    const onOpenChange = jest.fn()
    const { rerender } = render(<ImportInventoryDialog open onOpenChange={onOpenChange} access={access} />)
    const csv = ['warehouse_code,location_code,sku,quantity', ...rows.map(({ rowNumber }) => `W1,L1,SKU-${rowNumber},1`)].join('\n')
    const file = new File([csv], 'large-import.csv', { type: 'text/csv' })
    Object.defineProperty(file, 'text', { value: async () => csv })
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } })

    await screen.findByText(/large-import\.csv/)
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByText('Step 2 of 3 · Map CSV columns to fields')
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Import 100 rows' }))

    await screen.findByText('Processing 0 of 100 rows')
    expect(apiCallMock.mock.calls.some(([url]) => url.endsWith('/apply?async=1'))).toBe(true)
    expect(screen.getByRole('button', { name: 'Importing…' })).toBeDisabled()
    expect(onOpenChange).not.toHaveBeenCalled()

    try {
      mockImportJob.mockReturnValue({
        isError: false,
        data: {
          status: 'completed',
          processedCount: 100,
          totalCount: 100,
          result: {
            summary: { applied: 99, skipped: 0, failed: 1 },
            rows: [{ rowNumber: 100, status: 'failed', error: 'import_row_replay_mismatch' }],
          },
        },
      })
      rerender(<ImportInventoryDialog open onOpenChange={onOpenChange} access={access} />)
      await screen.findByText('Import finished with errors (99 applied, 0 skipped, 1 failed).')
      fireEvent.click(screen.getByText('Rows that could not be imported'))
      expect(screen.getByText('Row 100: Import failed.')).toBeInTheDocument()
    } finally {
      mockImportJob.mockReturnValue({ isError: false, data: undefined })
    }
  })

  it('displays a translated validation message for inactive_location rows in preview (#12067)', async () => {
    const apiCallMock = apiCall as jest.Mock
    apiCallMock.mockReset()
    apiCallMock.mockResolvedValue({
      ok: true,
      result: {
        ok: false,
        importBatchId: 'batch-inactive',
        summary: { totalRows: 1, validRows: 0, errorRows: 1, warningRows: 0, skipRows: 0 },
        rows: [
          {
            rowNumber: 1,
            status: 'error',
            errors: ['inactive_location'],
            warnings: [],
            input: {},
          },
        ],
      },
    })

    render(<ImportInventoryDialog open onOpenChange={jest.fn()} access={access} />)

    const csv = 'warehouse_code,location_code,sku,quantity\nW1,INACTIVE-1,SKU-1,5\n'
    const file = new File([csv], 'inactive.csv', { type: 'text/csv' })
    Object.defineProperty(file, 'text', { value: async () => csv })
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [file] } })

    await screen.findByText(/inactive\.csv/)
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByText('Step 2 of 3 · Map CSV columns to fields')
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))

    expect(
      await screen.findByText('Row 1: Location is inactive and cannot receive stock'),
    ).toBeTruthy()
    expect(screen.queryByText(/inactive_location/)).toBeNull()
  })
})

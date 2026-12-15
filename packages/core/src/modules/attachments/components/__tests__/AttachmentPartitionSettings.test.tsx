/** @jest-environment jsdom */

import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { AttachmentPartitionSettings } from '../AttachmentPartitionSettings'

const mockApiCall = jest.fn()
const mockReadApiResultOrThrow = jest.fn()
const mockFlash = jest.fn()
const mockConfirm = jest.fn()
const mockSurfaceRecordConflict = jest.fn(() => false)

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string, params?: Record<string, string>) => {
    let text = fallback ?? _key
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replace(`{{${k}}}`, v)
      }
    }
    return text
  },
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
  withScopedApiRequestHeaders: (_headers: Record<string, string>, fn: () => unknown) => fn(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => mockFlash(...args),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: (...args: unknown[]) => mockConfirm(...args),
    ConfirmDialogElement: null,
  }),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: (...args: unknown[]) => mockSurfaceRecordConflict(...args),
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({
    data,
    columns,
    rowActions,
  }: {
    data: Array<Record<string, unknown>>
    columns: Array<{ header: string; accessorKey: string; cell?: (ctx: { row: { original: Record<string, unknown> } }) => React.ReactNode }>
    rowActions?: (item: Record<string, unknown>) => React.ReactNode
  }) => (
    <div data-testid="partitions-table">
      {data.map((item) => (
        <div key={String(item.id)} data-testid={`partition-row-${String(item.code)}`}>
          {columns.map((col) => (
            <span key={col.accessorKey}>
              {col.cell ? col.cell({ row: { original: item } }) : String(item[col.accessorKey] ?? '')}
            </span>
          ))}
          {rowActions ? rowActions(item) : null}
        </div>
      ))}
    </div>
  ),
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: { items: Array<{ id: string; label: string; onSelect: () => void }> }) => (
    <div>
      {items.map((item) => (
        <button key={item.id} type="button" onClick={item.onSelect}>
          {item.label}
        </button>
      ))}
    </div>
  ),
}))

jest.mock('@open-mercato/ui/primitives/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) => (open ? <div role="dialog">{children}</div> : null),
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h3>{children}</h3>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

describe('AttachmentPartitionSettings (baseline characterization)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockReadApiResultOrThrow.mockResolvedValue({
      items: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          code: 'documents',
          title: 'Documents',
          description: 'Internal docs',
          isPublic: false,
          requiresOcr: true,
          ocrModel: null,
          storageDriver: 'local',
          configJson: null,
          extractDocumentStructure: false,
          indexDocumentSections: false,
          envKey: 'ATTACHMENTS_PARTITION_DOCUMENTS_ROOT',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
        {
          id: '22222222-2222-4222-8222-222222222222',
          code: 'exports',
          title: 'Exports',
          description: 'S3 exports',
          isPublic: false,
          requiresOcr: false,
          ocrModel: null,
          storageDriver: 's3',
          configJson: { bucket: 'acme-exports', region: 'eu-west-1' },
          extractDocumentStructure: false,
          indexDocumentSections: false,
          envKey: 'ATTACHMENTS_PARTITION_EXPORTS_ROOT',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    })
  })

  it('loads and displays configured partitions in the table', async () => {
    render(<AttachmentPartitionSettings s3Enabled={false} />)
    await waitFor(() => {
      expect(screen.getByTestId('partition-row-documents')).toBeTruthy()
      expect(screen.getByTestId('partition-row-exports')).toBeTruthy()
    })
    expect(screen.getByText('Documents')).toBeTruthy()
    expect(screen.getByText('Exports')).toBeTruthy()
  })

  it('opens create dialog with local storage driver default and S3 disabled hint when s3Enabled=false', async () => {
    render(<AttachmentPartitionSettings s3Enabled={false} />)
    await waitFor(() => {
      expect(screen.getByTestId('partition-row-documents')).toBeTruthy()
    })

    await act(async () => {
      fireEvent.click(screen.getByText('Add partition'))
    })

    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByText(/OM_ENABLE_STORAGE_S3=true/)).toBeTruthy()
  })

  it('disables save and shows error when editing an S3 partition while s3Enabled=false', async () => {
    render(<AttachmentPartitionSettings s3Enabled={false} />)
    await waitFor(() => {
      expect(screen.getByTestId('partition-row-exports')).toBeTruthy()
    })

    const exportsRow = screen.getByTestId('partition-row-exports')
    const editButton = exportsRow.querySelector('button')
    expect(editButton).toBeTruthy()

    await act(async () => {
      fireEvent.click(editButton!)
    })

    expect(screen.getByText(/This partition uses S3, but S3 is disabled/)).toBeTruthy()
    const saveButton = screen.getByText('Save changes') as HTMLButtonElement
    expect(saveButton.disabled).toBe(true)
  })

  it('renders dynamic storageProviders catalog, Enterprise warning, driver-switch info, and submits dynamic configFields', async () => {
    const catalog = [
      {
        id: 'open-mercato/local',
        driverKey: 'local',
        labelKey: 'attachments.storageProviders.local.label',
        defaultLabel: 'Local filesystem',
        mode: 'local' as const,
        edition: 'oss' as const,
        status: 'ready' as const,
        capabilities: {
          streamingUpload: true,
          streamingDownload: true,
          conditionalCreateOnly: true,
          signedUrls: false,
          listObjects: true,
          pendingUploadCleanup: true,
        },
        credentialModes: ['none' as const],
        configFields: [],
        missingEnv: [],
      },
      {
        id: 'open-mercato/enterprise-r2',
        driverKey: 'cloudflare-r2',
        labelKey: 'attachments.storageProviders.cloudflareR2.label',
        defaultLabel: 'Cloudflare R2',
        mode: 'remote' as const,
        edition: 'enterprise' as const,
        status: 'ready' as const,
        capabilities: {
          streamingUpload: true,
          streamingDownload: true,
          conditionalCreateOnly: true,
          signedUrls: true,
          listObjects: true,
          pendingUploadCleanup: true,
        },
        credentialModes: ['env' as const],
        configFields: [
          {
            key: 'bucket',
            labelKey: 'attachments.partitions.form.bucketLabel',
            defaultLabel: 'Bucket',
            type: 'text' as const,
            defaultPlaceholder: 'acme-r2-bucket',
          },
          {
            key: 'pathPrefix',
            labelKey: 'attachments.partitions.form.pathPrefixLabel',
            defaultLabel: 'Path prefix',
            type: 'text' as const,
            defaultPlaceholder: 'media/',
          },
        ],
        missingEnv: [],
      },
      {
        id: 'open-mercato/enterprise-gcs',
        driverKey: 'gcs',
        labelKey: 'attachments.storageProviders.gcs.label',
        defaultLabel: 'Google Cloud Storage',
        mode: 'remote' as const,
        edition: 'enterprise' as const,
        status: 'enterprise_required' as const,
        capabilities: {
          streamingUpload: true,
          streamingDownload: true,
          conditionalCreateOnly: true,
          signedUrls: true,
          listObjects: true,
          pendingUploadCleanup: true,
        },
        credentialModes: ['env' as const],
        configFields: [],
        missingEnv: [],
      },
    ]

    mockReadApiResultOrThrow.mockResolvedValueOnce({
      items: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          code: 'documents',
          title: 'Documents',
          description: 'Internal docs',
          isPublic: false,
          requiresOcr: false,
          ocrModel: null,
          storageDriver: 'local',
          configJson: null,
          hasAttachments: true,
          envKey: 'ATTACHMENTS_PARTITION_DOCUMENTS_ROOT',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    })
    mockApiCall.mockResolvedValueOnce({ ok: true, response: { ok: true } })

    render(<AttachmentPartitionSettings s3Enabled={false} storageProviders={catalog} />)
    await waitFor(() => {
      expect(screen.getByTestId('partition-row-documents')).toBeTruthy()
    })

    const docsRow = screen.getByTestId('partition-row-documents')
    await act(async () => {
      fireEvent.click(docsRow.querySelector('button')!)
    })

    const driverSelect = screen.getByLabelText('Storage Driver') as HTMLSelectElement
    // Switch to Enterprise-gated GCS -> warning + Save disabled
    await act(async () => {
      fireEvent.change(driverSelect, { target: { value: 'gcs' } })
    })
    expect(screen.getByText(/OM_ENABLE_ENTERPRISE_MODULES=true/)).toBeTruthy()
    expect(screen.getByText(/Existing attachments remain readable/)).toBeTruthy()
    expect((screen.getByText('Save changes') as HTMLButtonElement).disabled).toBe(true)

    // Switch to Ready Cloudflare R2 -> dynamic configFields rendered + Save enabled
    await act(async () => {
      fireEvent.change(driverSelect, { target: { value: 'cloudflare-r2' } })
    })
    const bucketInput = screen.getByLabelText('Bucket') as HTMLInputElement
    await act(async () => {
      fireEvent.change(bucketInput, { target: { value: 'eu-docs-bucket' } })
    })
    const saveButton = screen.getByText('Save changes') as HTMLButtonElement
    expect(saveButton.disabled).toBe(false)

    await act(async () => {
      fireEvent.click(saveButton)
    })

    expect(mockApiCall).toHaveBeenCalledWith(
      '/api/attachments/partitions',
      expect.objectContaining({
        method: 'PUT',
        body: expect.stringContaining('"storageDriver":"cloudflare-r2"'),
      }),
    )
    expect(mockApiCall).toHaveBeenCalledWith(
      '/api/attachments/partitions',
      expect.objectContaining({
        body: expect.stringContaining('"bucket":"eu-docs-bucket"'),
      }),
    )
  })
})

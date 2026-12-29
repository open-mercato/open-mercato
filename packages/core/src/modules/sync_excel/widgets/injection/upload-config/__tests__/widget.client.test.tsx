/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render, screen, waitFor, within, fireEvent } from '@testing-library/react'
import SyncExcelUploadConfigWidget from '../widget.client'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useRouter, usePathname, useSearchParams } from 'next/navigation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'

const mockReplace = jest.fn()
const mockRunMutation = jest.fn(async ({ operation }: { operation: () => Promise<unknown> }) => operation())
const mockRefreshLogs = jest.fn(async () => undefined)
const mockRefreshHealthSnapshot = jest.fn(async () => undefined)
const mockTranslate = (key: string, fallback?: string, values?: Record<string, unknown>) => {
  if (!fallback) return key
  return Object.entries(values ?? {}).reduce(
    (current, [name, value]) => current.replace(new RegExp(`\\{${name}\\}`, 'g'), String(value)),
    fallback,
  )
}

jest.mock('next/navigation', () => ({
  useRouter: jest.fn(),
  usePathname: jest.fn(),
  useSearchParams: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: mockRunMutation }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/customFieldDefs', () => ({
  useCustomFieldDefs: () => ({ data: [] }),
}))

const mockApiCall = apiCall as jest.MockedFunction<typeof apiCall>
const mockUseRouter = useRouter as jest.MockedFunction<typeof useRouter>
const mockUsePathname = usePathname as jest.MockedFunction<typeof usePathname>
const mockUseSearchParams = useSearchParams as jest.MockedFunction<typeof useSearchParams>
let currentSearchParams = new URLSearchParams('tab=logs&uploadId=upload-restore-1&runId=run-restore-1')

const previewResponse = {
  uploadId: 'upload-restore-1',
  filename: 'Leads.csv',
  mimeType: 'text/csv',
  fileSize: 1024,
  entityType: 'customers.person' as const,
  headers: ['Record Id', 'Email', 'Lead Name', 'Status'],
  sampleRows: [
    {
      'Record Id': 'lead-1',
      Email: 'ada@example.com',
      'Lead Name': 'Ada Lovelace',
      Status: 'Qualified',
    },
  ],
  totalRows: 1,
  suggestedMapping: {
    entityType: 'customers.person' as const,
    matchStrategy: 'externalId' as const,
    matchField: 'person.externalId',
    fields: [
      { externalField: 'Record Id', localField: 'person.externalId', mappingKind: 'external_id' },
      { externalField: 'Email', localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
      { externalField: 'Lead Name', localField: 'person.displayName', mappingKind: 'core' },
    ],
    unmappedColumns: ['Status'],
  },
}

const completedRun = {
  id: 'run-restore-1',
  status: 'completed' as const,
  createdCount: 1,
  updatedCount: 0,
  skippedCount: 0,
  failedCount: 0,
  lastError: null,
  progressJobId: 'job-restore-1',
  progressJob: {
    id: 'job-restore-1',
    status: 'completed' as const,
    progressPercent: 100,
    processedCount: 1,
    totalCount: 1,
    etaSeconds: null,
  },
}

describe('SyncExcelUploadConfigWidget', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockUseRouter.mockReturnValue({ replace: mockReplace } as any)
    mockUsePathname.mockReturnValue('/backend/integrations/sync_excel')
    currentSearchParams = new URLSearchParams('tab=logs&uploadId=upload-restore-1&runId=run-restore-1')
    mockUseSearchParams.mockImplementation(() => currentSearchParams as any)
    window.sessionStorage.clear()
    window.sessionStorage.setItem('om:sync_excel:session:sync_excel', JSON.stringify({
      uploadId: 'upload-restore-1',
      filename: 'Leads.csv',
      preview: previewResponse,
      mappingRows: [
        { sourceColumn: 'Record Id', targetField: 'person.externalId' },
        { sourceColumn: 'Email', targetField: 'person.primaryEmail' },
        { sourceColumn: 'Lead Name', targetField: 'person.displayName' },
        { sourceColumn: 'Status', targetField: 'person.status' },
      ],
      matchStrategy: 'email',
      runId: 'run-restore-1',
      progressJobId: 'job-restore-1',
    }))
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/sync_excel/preview?')) {
        return { ok: true, result: previewResponse } as any
      }
      if (url === '/api/data_sync/runs/run-restore-1') {
        return { ok: true, result: completedRun } as any
      }
      return { ok: false, result: null } as any
    })
  })

  it('restores preview, mapping, and run state from URL and session storage without dropping into the empty upload state', async () => {
    render(
      <SyncExcelUploadConfigWidget
        context={{
          integrationId: 'sync_excel',
          state: { isEnabled: true },
          refreshLogs: mockRefreshLogs,
          refreshHealthSnapshot: mockRefreshHealthSnapshot,
        }}
        data={{ state: { isEnabled: true } }}
      />,
    )

    await waitFor(() => expect(screen.getByText('Preview and mapping')).toBeTruthy())
    expect(screen.getByText('Import run status')).toBeTruthy()
    expect(screen.queryByText('Restoring the last CSV session...')).toBeNull()

    const statusRow = screen.getAllByText('Status').find((element) => element.tagName === 'TD')?.closest('tr')
    expect(statusRow).toBeTruthy()
    expect(within(statusRow as HTMLElement).getByRole('combobox')).toHaveValue('person.status')

    const matchStrategySelect = screen.getByLabelText('How to match existing people')
    expect(matchStrategySelect).toHaveValue('email')
    expect(mockApiCall).toHaveBeenCalledWith(
      '/api/sync_excel/preview?uploadId=upload-restore-1&entityType=customers.person',
      undefined,
      { fallback: null },
    )
    expect(mockApiCall).toHaveBeenCalledWith('/api/data_sync/runs/run-restore-1', undefined, { fallback: null })
    expect(
      mockApiCall.mock.calls.filter(([url]) => url === '/api/sync_excel/preview?uploadId=upload-restore-1&entityType=customers.person'),
    ).toHaveLength(1)
    expect(mockReplace).not.toHaveBeenCalled()
  })

  it('refreshes run status together with logs and health snapshot', async () => {
    render(
      <SyncExcelUploadConfigWidget
        context={{
          integrationId: 'sync_excel',
          state: { isEnabled: true },
          refreshLogs: mockRefreshLogs,
          refreshHealthSnapshot: mockRefreshHealthSnapshot,
        }}
        data={{ state: { isEnabled: true } }}
      />,
    )

    await waitFor(() => expect(screen.getByText('Import run status')).toBeTruthy())
    mockRefreshLogs.mockClear()
    mockRefreshHealthSnapshot.mockClear()
    mockApiCall.mockClear()
    mockApiCall.mockResolvedValue({ ok: true, result: completedRun } as any)

    fireEvent.click(screen.getByRole('button', { name: 'Refresh run status' }))

    await waitFor(() => expect(mockApiCall).toHaveBeenCalledWith('/api/data_sync/runs/run-restore-1', undefined, { fallback: null }))
    expect(mockRefreshLogs).toHaveBeenCalledTimes(1)
    expect(mockRefreshHealthSnapshot).toHaveBeenCalledTimes(1)
  })

  it('shows duplicate-risk notices but still allows starting a risky re-import', async () => {
    window.sessionStorage.setItem('om:sync_excel:session:sync_excel', JSON.stringify({
      uploadId: 'upload-restore-1',
      filename: 'Leads.csv',
      preview: previewResponse,
      mappingRows: [
        { sourceColumn: 'Record Id', targetField: 'person.externalId' },
        { sourceColumn: 'Email', targetField: 'person.primaryEmail' },
        { sourceColumn: 'Lead Name', targetField: 'person.displayName' },
      ],
      matchStrategy: 'custom',
      runId: 'run-restore-1',
      progressJobId: 'job-restore-1',
    }))

    render(
      <SyncExcelUploadConfigWidget
        context={{ integrationId: 'sync_excel', state: { isEnabled: true } }}
        data={{ state: { isEnabled: true } }}
      />,
    )

    await waitFor(() => expect(screen.getByText('Preview and mapping')).toBeTruthy())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start import' })).not.toBeDisabled())

    expect(screen.getByText('This upload already has a run')).toBeTruthy()
    expect(screen.getByText('Duplicate risk')).toBeTruthy()
    expect(flash).not.toHaveBeenCalled()
  })

  it('does not refetch preview when the same upload stays mounted and only the runId query param changes', async () => {
    currentSearchParams = new URLSearchParams('tab=logs&uploadId=upload-restore-1')
    window.sessionStorage.setItem('om:sync_excel:session:sync_excel', JSON.stringify({
      uploadId: 'upload-restore-1',
      filename: 'Leads.csv',
      preview: previewResponse,
      mappingRows: [
        { sourceColumn: 'Record Id', targetField: 'person.externalId' },
        { sourceColumn: 'Email', targetField: 'person.primaryEmail' },
        { sourceColumn: 'Lead Name', targetField: 'person.displayName' },
      ],
      matchStrategy: 'externalId',
      runId: 'run-restore-1',
      progressJobId: 'job-restore-1',
    }))

    const { rerender } = render(
      <SyncExcelUploadConfigWidget
        context={{
          integrationId: 'sync_excel',
          state: { isEnabled: true },
          refreshLogs: mockRefreshLogs,
          refreshHealthSnapshot: mockRefreshHealthSnapshot,
        }}
        data={{ state: { isEnabled: true } }}
      />,
    )

    await waitFor(() => expect(screen.getByText('Preview and mapping')).toBeTruthy())
    expect(
      mockApiCall.mock.calls.filter(([url]) => url === '/api/sync_excel/preview?uploadId=upload-restore-1&entityType=customers.person'),
    ).toHaveLength(1)

    currentSearchParams = new URLSearchParams('tab=logs&uploadId=upload-restore-1&runId=run-restore-1')
    rerender(
      <SyncExcelUploadConfigWidget
        context={{
          integrationId: 'sync_excel',
          state: { isEnabled: true },
          refreshLogs: mockRefreshLogs,
          refreshHealthSnapshot: mockRefreshHealthSnapshot,
        }}
        data={{ state: { isEnabled: true } }}
      />,
    )

    await waitFor(() => expect(screen.getByText('Import run status')).toBeTruthy())
    expect(
      mockApiCall.mock.calls.filter(([url]) => url === '/api/sync_excel/preview?uploadId=upload-restore-1&entityType=customers.person'),
    ).toHaveLength(1)
  })

  it('restores persisted preview metadata immediately while the API revalidation is still pending', async () => {
    currentSearchParams = new URLSearchParams('tab=logs&uploadId=upload-restore-1')
    let resolvePreview: ((value: any) => void) | null = null
    mockApiCall.mockImplementation((async (url: string) => {
      if (url.startsWith('/api/sync_excel/preview?')) {
        return await new Promise((resolve) => {
          resolvePreview = resolve
        })
      }
      if (url === '/api/data_sync/runs/run-restore-1') {
        return { ok: true, result: completedRun } as any
      }
      return { ok: false, result: null } as any
    }) as any)

    render(
      <SyncExcelUploadConfigWidget
        context={{
          integrationId: 'sync_excel',
          state: { isEnabled: true },
          refreshLogs: mockRefreshLogs,
          refreshHealthSnapshot: mockRefreshHealthSnapshot,
        }}
        data={{ state: { isEnabled: true } }}
      />,
    )

    await waitFor(() => expect(screen.getByText('Preview and mapping')).toBeTruthy())
    expect(screen.getByText('Leads.csv')).toBeTruthy()
    expect(resolvePreview).toBeTruthy()

    resolvePreview?.({ ok: true, result: previewResponse })

    await waitFor(() => expect(screen.getByText('Ready to import')).toBeTruthy())
  })

  it('restores the persisted session even when uploadId disappeared from the URL after tab navigation', async () => {
    currentSearchParams = new URLSearchParams('tab=sync_excel.injection.upload-config')

    render(
      <SyncExcelUploadConfigWidget
        context={{
          integrationId: 'sync_excel',
          state: { isEnabled: true },
          refreshLogs: mockRefreshLogs,
          refreshHealthSnapshot: mockRefreshHealthSnapshot,
        }}
        data={{ state: { isEnabled: true } }}
      />,
    )

    await waitFor(() => expect(screen.getByText('Preview and mapping')).toBeTruthy())
    expect(screen.getByText('Import run status')).toBeTruthy()
    expect(mockReplace).toHaveBeenCalledWith(
      '/backend/integrations/sync_excel?tab=sync_excel.injection.upload-config&uploadId=upload-restore-1&runId=run-restore-1',
    )
    expect(screen.getByLabelText('How to match existing people')).toHaveValue('email')
  })

  it('disambiguates duplicate headers by position and submits externalColumnIndex for the chosen duplicate', async () => {
    const dupPreview = {
      uploadId: 'upload-dup-1',
      filename: 'Dup.csv',
      mimeType: 'text/csv',
      fileSize: 512,
      entityType: 'customers.person' as const,
      headers: ['Lead Name', 'Email', 'Email'],
      sampleRows: [{ 'Lead Name': 'Ada Lovelace' }],
      sampleRowValues: [['Ada Lovelace', 'first@example.test', 'second@example.test']],
      totalRows: 1,
      suggestedMapping: {
        entityType: 'customers.person' as const,
        matchStrategy: 'email' as const,
        matchField: 'person.primaryEmail',
        fields: [
          { externalField: 'Lead Name', externalColumnIndex: 0, localField: 'person.displayName', mappingKind: 'core' },
          { externalField: 'Email', externalColumnIndex: 1, localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
        ],
        unmappedColumns: ['Email'],
        unmappedColumnIndices: [2],
      },
    }
    window.sessionStorage.clear()
    currentSearchParams = new URLSearchParams('tab=sync_excel.injection.upload-config&uploadId=upload-dup-1')
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/sync_excel/preview?')) {
        return { ok: true, result: dupPreview } as any
      }
      if (url === '/api/sync_excel/import') {
        return { ok: true, result: { runId: 'run-dup-1', progressJobId: null, status: 'pending' } } as any
      }
      if (url === '/api/data_sync/runs/run-dup-1') {
        return { ok: true, result: completedRun } as any
      }
      return { ok: false, result: null } as any
    })

    render(
      <SyncExcelUploadConfigWidget
        context={{ integrationId: 'sync_excel', state: { isEnabled: true } }}
        data={{ state: { isEnabled: true } }}
      />,
    )

    await waitFor(() => expect(screen.getByText('first@example.test')).toBeTruthy())
    expect(screen.getByText('second@example.test')).toBeTruthy()
    expect(screen.getByText('Column 2')).toBeTruthy()
    expect(screen.getByText('Column 3')).toBeTruthy()

    const firstEmailSelect = screen.getByLabelText('Email (Column 2)')
    const secondEmailSelect = screen.getByLabelText('Email (Column 3)')
    expect(firstEmailSelect).toHaveValue('person.primaryEmail')
    expect(secondEmailSelect).toHaveValue('')

    fireEvent.change(firstEmailSelect, { target: { value: '' } })
    fireEvent.change(secondEmailSelect, { target: { value: 'person.primaryEmail' } })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start import' })).not.toBeDisabled())
    fireEvent.click(screen.getByRole('button', { name: 'Start import' }))

    await waitFor(() => expect(mockApiCall).toHaveBeenCalledWith(
      '/api/sync_excel/import',
      expect.objectContaining({ method: 'POST' }),
      { fallback: null },
    ))
    const importCall = mockApiCall.mock.calls.find(([url]) => url === '/api/sync_excel/import')
    const submitted = JSON.parse(String((importCall?.[1] as RequestInit)?.body))
    expect(submitted.mapping.fields).toEqual([
      expect.objectContaining({ externalField: 'Lead Name', externalColumnIndex: 0, localField: 'person.displayName' }),
      expect.objectContaining({ externalField: 'Email', externalColumnIndex: 2, localField: 'person.primaryEmail' }),
    ])
    expect(submitted.mapping.unmappedColumns).toEqual(['Email'])
    expect(submitted.mapping.unmappedColumnIndices).toEqual([1])
  })

  it('flags ambiguous legacy sessionStorage mappings instead of silently assigning duplicate headers', async () => {
    const dupPreview = {
      uploadId: 'upload-dup-legacy',
      filename: 'Dup.csv',
      mimeType: 'text/csv',
      fileSize: 512,
      entityType: 'customers.person' as const,
      headers: ['Lead Name', 'Email', 'Email'],
      sampleRows: [{ 'Lead Name': 'Ada Lovelace' }],
      sampleRowValues: [['Ada Lovelace', 'first@example.test', 'second@example.test']],
      totalRows: 1,
      suggestedMapping: {
        entityType: 'customers.person' as const,
        matchStrategy: 'email' as const,
        matchField: 'person.primaryEmail',
        fields: [
          { externalField: 'Lead Name', externalColumnIndex: 0, localField: 'person.displayName', mappingKind: 'core' },
          { externalField: 'Email', externalColumnIndex: 1, localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
        ],
        unmappedColumns: ['Email'],
        unmappedColumnIndices: [2],
      },
    }
    window.sessionStorage.setItem('om:sync_excel:session:sync_excel', JSON.stringify({
      uploadId: 'upload-dup-legacy',
      filename: 'Dup.csv',
      preview: dupPreview,
      mappingRows: [
        { sourceColumn: 'Lead Name', targetField: 'person.displayName' },
        { sourceColumn: 'Email', targetField: 'person.primaryEmail' },
      ],
      matchStrategy: 'email',
      runId: null,
      progressJobId: null,
    }))
    currentSearchParams = new URLSearchParams('tab=sync_excel.injection.upload-config&uploadId=upload-dup-legacy')
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/sync_excel/preview?')) {
        return { ok: true, result: dupPreview } as any
      }
      return { ok: false, result: null } as any
    })

    render(
      <SyncExcelUploadConfigWidget
        context={{ integrationId: 'sync_excel', state: { isEnabled: true } }}
        data={{ state: { isEnabled: true } }}
      />,
    )

    await waitFor(() => expect(screen.getByText('Ambiguous column mapping')).toBeTruthy())
    expect(screen.getByLabelText('Email (Column 2)')).toHaveValue('')
    expect(screen.getByLabelText('Email (Column 3)')).toHaveValue('')
    expect(screen.getByRole('button', { name: 'Start import' })).toBeDisabled()
    expect(screen.queryByText('Ready to import')).toBeNull()
  })

  it('persists ambiguousMappingColumns across reloads, hides Ready to import for non-identity duplicates, and clears only the edited label', async () => {
    const dupCityPreview = {
      uploadId: 'upload-dup-city',
      filename: 'DupCity.csv',
      mimeType: 'text/csv',
      fileSize: 512,
      entityType: 'customers.person' as const,
      headers: ['Lead Name', 'Email', 'Email', 'City', 'City'],
      sampleRows: [{ 'Lead Name': 'Ada Lovelace' }],
      sampleRowValues: [['Ada Lovelace', 'a@example.test', 'b@example.test', 'Warsaw', 'Krakow']],
      totalRows: 1,
      suggestedMapping: {
        entityType: 'customers.person' as const,
        matchStrategy: 'email' as const,
        matchField: 'person.primaryEmail',
        fields: [
          { externalField: 'Lead Name', externalColumnIndex: 0, localField: 'person.displayName', mappingKind: 'core' },
          { externalField: 'Email', externalColumnIndex: 1, localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
        ],
        unmappedColumns: ['Email', 'City', 'City'],
        unmappedColumnIndices: [2, 3, 4],
      },
    }
    window.sessionStorage.setItem('om:sync_excel:session:sync_excel', JSON.stringify({
      uploadId: 'upload-dup-city',
      filename: 'DupCity.csv',
      preview: dupCityPreview,
      mappingRows: [
        { sourceColumn: 'Lead Name', targetField: 'person.displayName' },
        { sourceColumn: 'Email', targetField: 'person.primaryEmail' },
        { sourceColumn: 'City', targetField: 'address.city' },
      ],
      matchStrategy: 'email',
      runId: null,
      progressJobId: null,
    }))
    currentSearchParams = new URLSearchParams('tab=sync_excel.injection.upload-config&uploadId=upload-dup-city')
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/sync_excel/preview?')) {
        return { ok: true, result: dupCityPreview } as any
      }
      return { ok: false, result: null } as any
    })

    const { unmount } = render(
      <SyncExcelUploadConfigWidget
        context={{ integrationId: 'sync_excel', state: { isEnabled: true } }}
        data={{ state: { isEnabled: true } }}
      />,
    )

    await waitFor(() => expect(screen.getByText('Ambiguous column mapping')).toBeTruthy())
    expect(screen.queryByText('Ready to import')).toBeNull()
    expect(screen.getByRole('button', { name: 'Start import' })).toBeDisabled()

    // Editing Email resolves only Email; City stays ambiguous.
    fireEvent.change(screen.getByLabelText('Email (Column 2)'), { target: { value: 'person.primaryEmail' } })
    expect(screen.getByText('Ambiguous column mapping')).toBeTruthy()
    expect(screen.getByText('Multiple CSV columns share a header label. Select the exact column position for: City')).toBeTruthy()
    expect(screen.queryByText('Ready to import')).toBeNull()
    expect(screen.getByRole('button', { name: 'Start import' })).toBeDisabled()

    // Reloading again preserves the unresolved City ambiguity.
    unmount()
    render(
      <SyncExcelUploadConfigWidget
        context={{ integrationId: 'sync_excel', state: { isEnabled: true } }}
        data={{ state: { isEnabled: true } }}
      />,
    )
    await waitFor(() => expect(screen.getByText('Ambiguous column mapping')).toBeTruthy())
    expect(screen.getByText('Multiple CSV columns share a header label. Select the exact column position for: City')).toBeTruthy()
    expect(screen.queryByText('Ready to import')).toBeNull()
    expect(screen.getByRole('button', { name: 'Start import' })).toBeDisabled()
  })

  it('refreshes legacy cached previews without sampleRowValues instead of cancelling the preview request', async () => {
    const legacyCachedPreview = {
      uploadId: 'upload-dup-nosamples',
      filename: 'Dup.csv',
      mimeType: 'text/csv',
      fileSize: 512,
      entityType: 'customers.person' as const,
      headers: ['Lead Name', 'Email', 'Email'],
      sampleRows: [{ 'Lead Name': 'Ada Lovelace' }],
      totalRows: 1,
      suggestedMapping: {
        entityType: 'customers.person' as const,
        matchStrategy: 'email' as const,
        matchField: 'person.primaryEmail',
        fields: [
          { externalField: 'Lead Name', externalColumnIndex: 0, localField: 'person.displayName', mappingKind: 'core' },
          { externalField: 'Email', externalColumnIndex: 1, localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
        ],
        unmappedColumns: ['Email'],
      },
    }
    const freshServerPreview = {
      ...legacyCachedPreview,
      sampleRowValues: [['Ada Lovelace', 'first@example.test', 'second@example.test']],
    }
    let resolvePreview: ((value: any) => void) | null = null
    window.sessionStorage.setItem('om:sync_excel:session:sync_excel', JSON.stringify({
      uploadId: 'upload-dup-nosamples',
      filename: 'Dup.csv',
      preview: legacyCachedPreview,
      mappingRows: [
        { sourceColumn: 'Lead Name', columnIndex: 0, targetField: 'person.displayName' },
        { sourceColumn: 'Email', columnIndex: 1, targetField: 'person.primaryEmail' },
        { sourceColumn: 'Email', columnIndex: 2, targetField: '' },
      ],
      matchStrategy: 'email',
      runId: null,
      progressJobId: null,
    }))
    currentSearchParams = new URLSearchParams('tab=sync_excel.injection.upload-config&uploadId=upload-dup-nosamples')
    mockApiCall.mockImplementation((async (url: string) => {
      if (url.startsWith('/api/sync_excel/preview?')) {
        return await new Promise((resolve) => {
          resolvePreview = resolve
        })
      }
      return { ok: false, result: null } as any
    }) as any)

    render(
      <SyncExcelUploadConfigWidget
        context={{ integrationId: 'sync_excel', state: { isEnabled: true } }}
        data={{ state: { isEnabled: true } }}
      />,
    )

    await waitFor(() => expect(screen.getByText('Preview and mapping')).toBeTruthy())
    expect(resolvePreview).toBeTruthy()
    resolvePreview?.({ ok: true, result: freshServerPreview })

    await waitFor(() => expect(screen.getByText('first@example.test')).toBeTruthy())
    expect(screen.getByText('second@example.test')).toBeTruthy()
  })

  it('flags duplicate, out-of-range, non-integer, negative, non-number, and mixed explicit columnIndex snapshots', async () => {
    const dupPreview = {
      uploadId: 'upload-dup-mixed',
      filename: 'Dup.csv',
      mimeType: 'text/csv',
      fileSize: 512,
      entityType: 'customers.person' as const,
      headers: ['Lead Name', 'Email', 'Email'],
      sampleRows: [{ 'Lead Name': 'Ada Lovelace' }],
      sampleRowValues: [['Ada Lovelace', 'first@example.test', 'second@example.test']],
      totalRows: 1,
      suggestedMapping: {
        entityType: 'customers.person' as const,
        matchStrategy: 'email' as const,
        matchField: 'person.primaryEmail',
        fields: [
          { externalField: 'Lead Name', externalColumnIndex: 0, localField: 'person.displayName', mappingKind: 'core' },
          { externalField: 'Email', externalColumnIndex: 1, localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
        ],
        unmappedColumns: ['Email'],
      },
    }
    window.sessionStorage.setItem('om:sync_excel:session:sync_excel', JSON.stringify({
      uploadId: 'upload-dup-mixed',
      filename: 'Dup.csv',
      preview: dupPreview,
      mappingRows: [
        { sourceColumn: 'Lead Name', targetField: 'person.displayName' },
        { sourceColumn: 'Email', columnIndex: 1, targetField: 'person.primaryEmail' },
        { sourceColumn: 'Email', columnIndex: 1, targetField: 'person.description' },
        { sourceColumn: 'Notes', columnIndex: 9, targetField: 'person.description' },
        { sourceColumn: 'BadFloat', columnIndex: 1.5, targetField: 'person.source' },
        { sourceColumn: 'BadNeg', columnIndex: -1, targetField: 'person.status' },
        { sourceColumn: 'BadStr', columnIndex: '1', targetField: 'person.jobTitle' },
        { sourceColumn: 'BadNull', columnIndex: null, targetField: 'person.firstName' },
      ],
      matchStrategy: 'email',
      runId: null,
      progressJobId: null,
    }))
    currentSearchParams = new URLSearchParams('tab=sync_excel.injection.upload-config&uploadId=upload-dup-mixed')
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/sync_excel/preview?')) {
        return { ok: true, result: dupPreview } as any
      }
      return { ok: false, result: null } as any
    })

    render(
      <SyncExcelUploadConfigWidget
        context={{ integrationId: 'sync_excel', state: { isEnabled: true } }}
        data={{ state: { isEnabled: true } }}
      />,
    )

    await waitFor(() => expect(screen.getByText('Ambiguous column mapping')).toBeTruthy())
    expect(screen.getByText(/Select the exact column position for: .*Notes.*BadFloat.*BadNeg.*Email.*BadStr.*BadNull|Select the exact column position for: .*BadStr.*BadNull.*Notes.*BadFloat.*BadNeg.*Email/)).toBeTruthy()
    expect(screen.getByLabelText('Email (Column 2)')).toHaveValue('')
    expect(screen.getByLabelText('Lead Name')).toHaveValue('person.displayName')
    expect(screen.getByRole('button', { name: 'Start import' })).toBeDisabled()
  })

  it('retries preview refresh after URL sync and preserves edits made while preview refresh is in flight', async () => {
    const cachedPreview = {
      uploadId: 'upload-dup-urlsync',
      filename: 'Dup.csv',
      mimeType: 'text/csv',
      fileSize: 512,
      entityType: 'customers.person' as const,
      headers: ['Lead Name', 'toString', 'Email', 'Email'],
      sampleRows: [{ 'Lead Name': 'Ada Lovelace' }],
      totalRows: 1,
      suggestedMapping: {
        entityType: 'customers.person' as const,
        matchStrategy: 'email' as const,
        matchField: 'person.primaryEmail',
        fields: [
          { externalField: 'Lead Name', externalColumnIndex: 0, localField: 'person.displayName', mappingKind: 'core' },
          { externalField: 'Email', externalColumnIndex: 2, localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
        ],
        unmappedColumns: ['toString', 'Email'],
      },
    }
    const freshPreview = {
      ...cachedPreview,
      sampleRowValues: [['Ada Lovelace', 'proto-val', 'first@example.test', 'second@example.test']],
    }
    const resolvers: Array<(value: any) => void> = []
    window.sessionStorage.setItem('om:sync_excel:session:sync_excel', JSON.stringify({
      uploadId: 'upload-dup-urlsync',
      filename: 'Dup.csv',
      preview: cachedPreview,
      mappingRows: [
        { sourceColumn: 'Lead Name', columnIndex: 0, targetField: 'person.displayName' },
        { sourceColumn: 'toString', columnIndex: 1, targetField: '' },
        { sourceColumn: 'Email', columnIndex: 2, targetField: 'person.primaryEmail' },
        { sourceColumn: 'Email', columnIndex: 3, targetField: '' },
      ],
      matchStrategy: 'email',
      runId: null,
      progressJobId: null,
    }))
    currentSearchParams = new URLSearchParams('tab=sync_excel.injection.upload-config')
    mockApiCall.mockImplementation((async (url: string) => {
      if (url.startsWith('/api/sync_excel/preview?')) {
        return await new Promise((resolve) => {
          resolvers.push(resolve)
        })
      }
      return { ok: false, result: null } as any
    }) as any)

    const { rerender } = render(
      <SyncExcelUploadConfigWidget
        context={{ integrationId: 'sync_excel', state: { isEnabled: true } }}
        data={{ state: { isEnabled: true } }}
      />,
    )

    await waitFor(() => expect(screen.getByText('Preview and mapping')).toBeTruthy())
    expect(resolvers).toHaveLength(1)
    // Before sampleRowValues arrives, Object.prototype header toString renders as em-dash rather than a function.
    const toStringRow = screen.getAllByText('toString').find((element) => element.tagName === 'TD')?.closest('tr')
    expect(within(toStringRow as HTMLElement).getByText('—')).toBeTruthy()

    // Simulate router.replace updating uploadId in URL before the first fetch resolves.
    currentSearchParams = new URLSearchParams('tab=sync_excel.injection.upload-config&uploadId=upload-dup-urlsync')
    rerender(
      <SyncExcelUploadConfigWidget
        context={{ integrationId: 'sync_excel', state: { isEnabled: true } }}
        data={{ state: { isEnabled: true } }}
      />,
    )
    await waitFor(() => expect(resolvers).toHaveLength(2))

    // User switches duplicate Email selection while the second fetch is still in flight.
    fireEvent.change(screen.getByLabelText('Email (Column 3)'), { target: { value: '' } })
    fireEvent.change(screen.getByLabelText('Email (Column 4)'), { target: { value: 'person.primaryEmail' } })

    // Resolving the stale first request is ignored; resolving the second delivers sampleRowValues without reverting edits.
    resolvers[0]?.({ ok: true, result: freshPreview })
    resolvers[1]?.({ ok: true, result: freshPreview })

    await waitFor(() => expect(screen.getByText('first@example.test')).toBeTruthy())
    expect(screen.getByText('second@example.test')).toBeTruthy()
    expect(screen.getByText('proto-val')).toBeTruthy()
    expect(screen.getByLabelText('Email (Column 3)')).toHaveValue('')
    expect(screen.getByLabelText('Email (Column 4)')).toHaveValue('person.primaryEmail')
  })

  it('preserves ambiguity when every persisted mappingRow has an invalid non-number columnIndex', async () => {
    const singlePreview = {
      uploadId: 'upload-all-invalid',
      filename: 'Single.csv',
      mimeType: 'text/csv',
      fileSize: 128,
      entityType: 'customers.person' as const,
      headers: ['Email'],
      sampleRows: [{ Email: 'ada@example.test' }],
      sampleRowValues: [['ada@example.test']],
      totalRows: 1,
      suggestedMapping: {
        entityType: 'customers.person' as const,
        matchStrategy: 'email' as const,
        matchField: 'person.primaryEmail',
        fields: [
          { externalField: 'Email', externalColumnIndex: 0, localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
        ],
        unmappedColumns: [],
      },
    }
    window.sessionStorage.setItem('om:sync_excel:session:sync_excel', JSON.stringify({
      uploadId: 'upload-all-invalid',
      filename: 'Single.csv',
      preview: singlePreview,
      mappingRows: [
        { sourceColumn: 'Email', columnIndex: '0', targetField: 'person.primaryEmail' },
      ],
      matchStrategy: 'email',
      runId: null,
      progressJobId: null,
    }))
    currentSearchParams = new URLSearchParams('tab=sync_excel.injection.upload-config&uploadId=upload-all-invalid')
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/sync_excel/preview?')) {
        return { ok: true, result: singlePreview } as any
      }
      return { ok: false, result: null } as any
    })

    render(
      <SyncExcelUploadConfigWidget
        context={{ integrationId: 'sync_excel', state: { isEnabled: true } }}
        data={{ state: { isEnabled: true } }}
      />,
    )

    await waitFor(() => expect(screen.getByText('Ambiguous column mapping')).toBeTruthy())
    expect(screen.getByText('Multiple CSV columns share a header label. Select the exact column position for: Email')).toBeTruthy()
    expect(screen.getByLabelText('Email')).toHaveValue('')
    expect(screen.getByRole('button', { name: 'Start import' })).toBeDisabled()
  })

  it('ignores stale restoreSession responses and failures after a newer CSV upload finishes', async () => {
    const oldPreview = {
      uploadId: 'upload-old',
      filename: 'Old.csv',
      mimeType: 'text/csv',
      fileSize: 128,
      entityType: 'customers.person' as const,
      headers: ['Lead Name', 'Email'],
      sampleRows: [{ 'Lead Name': 'Old Lead', Email: 'old@example.test' }],
      sampleRowValues: [['Old Lead', 'old@example.test']],
      totalRows: 1,
      suggestedMapping: {
        entityType: 'customers.person' as const,
        matchStrategy: 'email' as const,
        matchField: 'person.primaryEmail',
        fields: [
          { externalField: 'Lead Name', externalColumnIndex: 0, localField: 'person.displayName', mappingKind: 'core' },
          { externalField: 'Email', externalColumnIndex: 1, localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
        ],
        unmappedColumns: [],
      },
    }
    const newPreview = {
      ...oldPreview,
      uploadId: 'upload-new',
      filename: 'New.csv',
      sampleRows: [{ 'Lead Name': 'New Lead', Email: 'new@example.test' }],
      sampleRowValues: [['New Lead', 'new@example.test']],
    }
    let resolveOldRestore: ((value: any) => void) | null = null
    window.sessionStorage.setItem('om:sync_excel:session:sync_excel', JSON.stringify({
      uploadId: 'upload-old',
      filename: 'Old.csv',
      preview: oldPreview,
      mappingRows: [
        { sourceColumn: 'Lead Name', columnIndex: 0, targetField: 'person.displayName' },
        { sourceColumn: 'Email', columnIndex: 1, targetField: 'person.primaryEmail' },
      ],
      matchStrategy: 'email',
      runId: null,
      progressJobId: null,
    }))
    currentSearchParams = new URLSearchParams('tab=sync_excel.injection.upload-config&uploadId=upload-old')
    mockApiCall.mockImplementation((async (url: string) => {
      if (url.startsWith('/api/sync_excel/preview?uploadId=upload-old')) {
        return await new Promise((resolve) => {
          resolveOldRestore = resolve
        })
      }
      if (url === '/api/sync_excel/upload') {
        return { ok: true, result: newPreview } as any
      }
      return { ok: false, result: null } as any
    }) as any)

    render(
      <SyncExcelUploadConfigWidget
        context={{ integrationId: 'sync_excel', state: { isEnabled: true } }}
        data={{ state: { isEnabled: true } }}
      />,
    )

    await waitFor(() => expect(screen.getByText('Old.csv')).toBeTruthy())
    expect(resolveOldRestore).toBeTruthy()

    const fileInput = screen.getByLabelText('CSV file')
    fireEvent.change(fileInput, { target: { files: [new File(['Lead Name,Email\nNew Lead,new@example.test\n'], 'New.csv', { type: 'text/csv' })] } })
    fireEvent.click(screen.getByRole('button', { name: 'Upload and preview' }))
    await waitFor(() => expect(screen.getByText('New Lead')).toBeTruthy())

    // Late resolution of the superseded restore request must not overwrite New.csv.
    resolveOldRestore?.({ ok: true, result: oldPreview })
    await waitFor(() => expect(screen.queryByText('Old.csv')).toBeNull())
    expect(screen.getByText('New.csv')).toBeTruthy()
    expect(screen.getByText('New Lead')).toBeTruthy()
  })

  it('ignores stale restoreSession failures after a newer CSV upload finishes', async () => {
    const oldPreview = {
      uploadId: 'upload-old-fail',
      filename: 'OldFail.csv',
      mimeType: 'text/csv',
      fileSize: 128,
      entityType: 'customers.person' as const,
      headers: ['Lead Name', 'Email'],
      sampleRows: [{ 'Lead Name': 'Old Lead', Email: 'old@example.test' }],
      sampleRowValues: [['Old Lead', 'old@example.test']],
      totalRows: 1,
      suggestedMapping: {
        entityType: 'customers.person' as const,
        matchStrategy: 'email' as const,
        matchField: 'person.primaryEmail',
        fields: [
          { externalField: 'Lead Name', externalColumnIndex: 0, localField: 'person.displayName', mappingKind: 'core' },
          { externalField: 'Email', externalColumnIndex: 1, localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
        ],
        unmappedColumns: [],
      },
    }
    const newPreview = {
      ...oldPreview,
      uploadId: 'upload-new-win',
      filename: 'NewWin.csv',
      sampleRows: [{ 'Lead Name': 'Winner Lead', Email: 'winner@example.test' }],
      sampleRowValues: [['Winner Lead', 'winner@example.test']],
    }
    let resolveOldRestore: ((value: any) => void) | null = null
    window.sessionStorage.setItem('om:sync_excel:session:sync_excel', JSON.stringify({
      uploadId: 'upload-old-fail',
      filename: 'OldFail.csv',
      preview: oldPreview,
      mappingRows: [
        { sourceColumn: 'Lead Name', columnIndex: 0, targetField: 'person.displayName' },
        { sourceColumn: 'Email', columnIndex: 1, targetField: 'person.primaryEmail' },
      ],
      matchStrategy: 'email',
      runId: null,
      progressJobId: null,
    }))
    currentSearchParams = new URLSearchParams('tab=sync_excel.injection.upload-config&uploadId=upload-old-fail')
    mockApiCall.mockImplementation((async (url: string) => {
      if (url.startsWith('/api/sync_excel/preview?uploadId=upload-old-fail')) {
        return await new Promise((resolve) => {
          resolveOldRestore = resolve
        })
      }
      if (url === '/api/sync_excel/upload') {
        return { ok: true, result: newPreview } as any
      }
      return { ok: false, result: null } as any
    }) as any)

    render(
      <SyncExcelUploadConfigWidget
        context={{ integrationId: 'sync_excel', state: { isEnabled: true } }}
        data={{ state: { isEnabled: true } }}
      />,
    )

    await waitFor(() => expect(screen.getByText('OldFail.csv')).toBeTruthy())
    const fileInput = screen.getByLabelText('CSV file')
    fireEvent.change(fileInput, { target: { files: [new File(['Lead Name,Email\nWinner Lead,winner@example.test\n'], 'NewWin.csv', { type: 'text/csv' })] } })
    fireEvent.click(screen.getByRole('button', { name: 'Upload and preview' }))
    await waitFor(() => expect(screen.getByText('Winner Lead')).toBeTruthy())

    // Late failure of the superseded restore request must not wipe NewWin.csv.
    resolveOldRestore?.({ ok: false, result: null })
    await Promise.resolve()
    expect(screen.getByText('NewWin.csv')).toBeTruthy()
    expect(screen.getByText('Winner Lead')).toBeTruthy()
  })
})

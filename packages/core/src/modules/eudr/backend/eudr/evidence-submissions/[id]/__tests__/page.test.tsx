/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import { updateCrud } from '@open-mercato/ui/backend/utils/crud'
import EditEudrEvidenceSubmissionPage from '../page'

const apiCallMock = jest.fn()
let mockGrantedFeatures: string[] = []

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ isReady: true, payload: { grantedFeatures: mockGrantedFeatures } }),
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  ErrorMessage: ({ label }: { label: string }) => <div>{label}</div>,
  LoadingMessage: ({ label }: { label: string }) => <div>{label}</div>,
  RecordNotFoundState: ({ label }: { label: string }) => <div>{label}</div>,
}))

jest.mock('@open-mercato/ui/backend/SectionHeader', () => ({
  CollapsibleSection: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/primitives/textarea', () => ({
  Textarea: (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...props} />,
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  updateCrud: jest.fn().mockResolvedValue({ ok: true }),
  deleteCrud: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({
  createCrudFormError: (message: string, fieldErrors?: Record<string, string>) =>
    Object.assign(new Error(message), { fieldErrors }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const stableTranslate = (key: string) => key
  return {
    useT: () => stableTranslate,
    useLocale: () => 'pl',
    I18nProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  }
})

const crudFormPropsCapture: { current: Record<string, unknown> | null } = { current: null }
jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: Record<string, unknown>) => {
    crudFormPropsCapture.current = props
    return <div>form</div>
  },
}))

jest.mock('@open-mercato/core/modules/attachments/fields/attachment', () => ({
  AttachmentInput: ({ onUploaded, disabled }: { onUploaded?: () => void; disabled?: boolean }) => (
    <button type="button" data-testid="mock-upload" disabled={disabled} onClick={() => onUploaded?.()}>
      upload
    </button>
  ),
}))

jest.mock('../../../../../components/formConfig', () => ({
  CompanySelectField: () => null,
  CountrySelectField: () => null,
  MappingSelectField: () => null,
  PlotMultiSelectField: () => null,
  StatementSelectField: () => null,
  commodityOptions: () => [],
  submissionStatusOptions: () => [],
  parseGeolocationInput: () => null,
}))

const STALE_UPDATED_AT = '2026-07-30T14:27:22.000Z'
const FRESH_UPDATED_AT = '2026-07-30T14:29:57.000Z'

function submissionRecord(updatedAt: string) {
  return {
    id: 'sub-1',
    supplierEntityId: 'supplier-1',
    supplierSnapshot: null,
    commodity: 'cocoa',
    productMappingId: null,
    statementId: null,
    plotIds: [],
    originCountry: null,
    geolocation: null,
    quantityKg: null,
    batchNumber: null,
    harvestFrom: null,
    harvestTo: null,
    producerName: null,
    attachmentIds: [],
    status: 'draft',
    completenessScore: 33,
    missingFields: [],
    notes: null,
    createdAt: '2026-07-30T14:00:00.000Z',
    updatedAt,
  }
}

describe('EditEudrEvidenceSubmissionPage optimistic-lock snapshot', () => {
  beforeEach(() => {
    mockGrantedFeatures = ['eudr.*']
    apiCallMock.mockReset()
    ;(updateCrud as jest.Mock).mockClear()
    crudFormPropsCapture.current = null
  })

  it.each([
    ['submitted', true],
    ['available', true],
    ['draft', false],
    ['inaccessible', true],
  ])('respects the linked statement state %s for both evidence and attachments', async (status, readOnly) => {
    apiCallMock
      .mockResolvedValueOnce({ ok: true, result: { items: [{ ...submissionRecord(STALE_UPDATED_AT), statementId: 'stmt-1' }] } })
      .mockResolvedValueOnce(status === 'inaccessible'
        ? { ok: false, status: 403 }
        : { ok: true, result: { items: [{ id: 'stmt-1', status, commodity: 'cocoa' }] } })

    renderWithProviders(<EditEudrEvidenceSubmissionPage params={{ id: 'sub-1' }} />)

    const upload = await screen.findByTestId('mock-upload')
    expect(upload).toHaveProperty('disabled', readOnly)
    expect(crudFormPropsCapture.current?.readOnly).toBe(readOnly)
    expect(crudFormPropsCapture.current?.deleteVisible).toBe(!readOnly)
    if (status === 'available' || status === 'submitted') {
      expect(screen.getByRole('link', { name: /eudr.statements.list.actions.view/ })).toHaveAttribute('href', '/backend/eudr/statements/stmt-1')
    }
  })

  it('reports a failed statement lookup and keeps the submission read-only', async () => {
    const failure = new TypeError('Failed to fetch')
    apiCallMock
      .mockResolvedValueOnce({ ok: true, result: { items: [{ ...submissionRecord(STALE_UPDATED_AT), statementId: 'stmt-1' }] } })
      .mockRejectedValueOnce(failure)
    const report = jest.fn()
    const unregister = registerTelemetryErrorReporter(report)
    try {
      renderWithProviders(<EditEudrEvidenceSubmissionPage params={{ id: 'sub-1' }} />)
      expect(await screen.findByTestId('mock-upload')).toBeDisabled()
      expect(crudFormPropsCapture.current?.readOnly).toBe(true)
      expect(report).toHaveBeenCalledTimes(1)
      expect(report).toHaveBeenCalledWith(failure, { module: 'eudr', code: 'eudr.submission_statements_load_failed' })
    } finally {
      unregister()
    }
  })

  it('shows the filed status without a statement link for a submission manager with statement view only', async () => {
    mockGrantedFeatures = ['eudr.submissions.manage', 'eudr.statements.view']
    apiCallMock
      .mockResolvedValueOnce({ ok: true, result: { items: [{ ...submissionRecord(STALE_UPDATED_AT), statementId: 'stmt-1' }] } })
      .mockResolvedValueOnce({ ok: true, result: { items: [{ id: 'stmt-1', status: 'available', commodity: 'cocoa' }] } })

    renderWithProviders(<EditEudrEvidenceSubmissionPage params={{ id: 'sub-1' }} />)
    expect((await screen.findByText('eudr.statementStatus.available')).closest('a')).toBeNull()
    expect(screen.queryByRole('link', { name: /eudr.statements.list.actions.view/ })).not.toBeInTheDocument()
    expect(crudFormPropsCapture.current?.readOnly).toBe(true)
  })

  it('refreshes the lock snapshot after an attachment upload without remounting the form', async () => {
    apiCallMock
      .mockResolvedValueOnce({ ok: true, result: { items: [submissionRecord(STALE_UPDATED_AT)] } })
      .mockResolvedValueOnce({ ok: true, result: { items: [submissionRecord(FRESH_UPDATED_AT)] } })

    renderWithProviders(<EditEudrEvidenceSubmissionPage params={{ id: 'sub-1' }} />)

    await waitFor(() => {
      expect(crudFormPropsCapture.current).not.toBeNull()
    })
    expect(crudFormPropsCapture.current?.optimisticLockUpdatedAt).toBe(STALE_UPDATED_AT)
    const initialValuesBeforeUpload = crudFormPropsCapture.current?.initialValues

    fireEvent.click(screen.getByTestId('mock-upload'))

    await waitFor(() => {
      expect(crudFormPropsCapture.current?.optimisticLockUpdatedAt).toBe(FRESH_UPDATED_AT)
    })
    expect(apiCallMock).toHaveBeenCalledTimes(2)
    expect(crudFormPropsCapture.current?.initialValues).toBe(initialValuesBeforeUpload)
  })

  it('keeps the original version if another editor changed the batch during upload', async () => {
    apiCallMock
      .mockResolvedValueOnce({ ok: true, result: { items: [submissionRecord(STALE_UPDATED_AT)] } })
      .mockResolvedValueOnce({ ok: true, result: { items: [{ ...submissionRecord(FRESH_UPDATED_AT), batchNumber: 'other' }] } })
    renderWithProviders(<EditEudrEvidenceSubmissionPage params={{ id: 'sub-1' }} />)
    fireEvent.click(await screen.findByTestId('mock-upload'))
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(2))
    expect(crudFormPropsCapture.current?.optimisticLockUpdatedAt).toBe(STALE_UPDATED_AT)
  })

  it('submits localized mass as a numeric quantity', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, result: { items: [submissionRecord(STALE_UPDATED_AT)] } })
    renderWithProviders(<EditEudrEvidenceSubmissionPage params={{ id: 'sub-1' }} />)
    await screen.findByTestId('mock-upload')
    const submit = crudFormPropsCapture.current?.onSubmit as (data: Record<string, unknown>) => Promise<void>
    await submit({ ...submissionRecord(STALE_UPDATED_AT), quantityKg: '132,5' })
    expect(updateCrud).toHaveBeenCalledWith(
      'eudr/evidence-submissions', expect.objectContaining({ quantityKg: 132.5 }), expect.anything(),
    )
  })

  it('rejects quantityKg of 10^11 or more with a field error before calling updateCrud', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, result: { items: [submissionRecord(STALE_UPDATED_AT)] } })
    renderWithProviders(<EditEudrEvidenceSubmissionPage params={{ id: 'sub-1' }} />)
    await screen.findByTestId('mock-upload')
    const submit = crudFormPropsCapture.current?.onSubmit as (data: Record<string, unknown>) => Promise<void>
    await expect(submit({ ...submissionRecord(STALE_UPDATED_AT), quantityKg: '1000000000000' })).rejects.toMatchObject({
      message: 'eudr.errors.quantityTooLarge',
      fieldErrors: { quantityKg: 'eudr.errors.quantityTooLarge' },
    })
    expect(updateCrud).not.toHaveBeenCalled()
  })

  it('submits the maximum valid numeric(14,3) quantityKg', async () => {
    apiCallMock.mockResolvedValueOnce({ ok: true, result: { items: [submissionRecord(STALE_UPDATED_AT)] } })
    renderWithProviders(<EditEudrEvidenceSubmissionPage params={{ id: 'sub-1' }} />)
    await screen.findByTestId('mock-upload')
    const submit = crudFormPropsCapture.current?.onSubmit as (data: Record<string, unknown>) => Promise<void>
    await submit({ ...submissionRecord(STALE_UPDATED_AT), quantityKg: '99999999999,999' })
    expect(updateCrud).toHaveBeenCalledWith(
      'eudr/evidence-submissions', expect.objectContaining({ quantityKg: 99_999_999_999.999 }), expect.anything(),
    )
  })

  it('keeps the loaded snapshot when the refresh call fails', async () => {
    apiCallMock
      .mockResolvedValueOnce({ ok: true, result: { items: [submissionRecord(STALE_UPDATED_AT)] } })
      .mockResolvedValueOnce({ ok: false, result: null })

    renderWithProviders(<EditEudrEvidenceSubmissionPage params={{ id: 'sub-1' }} />)

    await waitFor(() => {
      expect(crudFormPropsCapture.current).not.toBeNull()
    })

    fireEvent.click(screen.getByTestId('mock-upload'))

    await waitFor(() => {
      expect(apiCallMock).toHaveBeenCalledTimes(2)
    })
    expect(crudFormPropsCapture.current?.optimisticLockUpdatedAt).toBe(STALE_UPDATED_AT)
  })
})

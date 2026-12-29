/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'

const mockReadApiResultOrThrow = jest.fn()
const mockApiCall = jest.fn()
const mockCrudFormProps = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  updateCrud: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({
  createCrudFormError: jest.fn((message: string) => new Error(message)),
  raiseCrudError: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
}))

jest.mock('@open-mercato/core/modules/entities/components/useRecordsEntityGuard', () => ({
  useRecordsEntityGuard: () => 'allowed',
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  LoadingMessage: ({ label }: { label: string }) => <div data-testid="loading-message">{label}</div>,
  ErrorMessage: ({ label }: { label: string }) => (
    <div role="alert" data-testid="error-message">
      {label}
    </div>
  ),
  RecordNotFoundState: ({ label, backHref }: { label: string; backHref?: string }) => (
    <div data-testid="record-not-found">
      <span>{label}</span>
      {backHref ? <a href={backHref}>Back to list</a> : null}
    </div>
  ),
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: Record<string, unknown>) => {
    mockCrudFormProps(props)
    return (
      <form data-testid="crud-form">
        <h1>{String(props.title ?? '')}</h1>
        <button type="submit">{String(props.submitLabel ?? 'Save')}</button>
      </form>
    )
  },
}))

const EditRecordPage = require('../[entityId]/records/[recordId]/page').default

describe('user entity edit record page', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('shows LoadingMessage while loading and does not render CrudForm prematurely', async () => {
    let resolveRequest: (value: { items: Record<string, unknown>[] }) => void = () => {}
    mockReadApiResultOrThrow.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRequest = resolve
        }),
    )

    render(<EditRecordPage params={{ entityId: 'custom%3Anotes', recordId: 'rec-1' }} />)

    expect(screen.getByTestId('loading-message')).toHaveTextContent('Loading record...')
    expect(screen.queryByTestId('crud-form')).not.toBeInTheDocument()

    await act(async () => {
      resolveRequest({
        items: [{ id: 'rec-1', title: 'Hello', updatedAt: '2026-06-01T10:00:00.000Z' }],
      })
    })

    expect(await screen.findByTestId('crud-form')).toBeInTheDocument()
  })

  it('renders RecordNotFoundState with back link and no CrudForm when API returns empty items', async () => {
    mockReadApiResultOrThrow.mockResolvedValue({ items: [] })

    render(<EditRecordPage params={{ entityId: 'custom%3Anotes', recordId: 'deleted-id' }} />)

    const notFound = await screen.findByTestId('record-not-found')
    expect(notFound).toHaveTextContent('Record not found')
    const backLink = screen.getByRole('link', { name: 'Back to list' })
    expect(backLink).toHaveAttribute('href', '/backend/entities/user/custom%3Anotes/records')
    expect(screen.queryByTestId('crud-form')).not.toBeInTheDocument()
    expect(screen.queryByTestId('error-message')).not.toBeInTheDocument()
  })

  it('renders RecordNotFoundState and no CrudForm when API rejects with 404', async () => {
    const err = Object.assign(new Error('Record not found'), { status: 404 })
    mockReadApiResultOrThrow.mockRejectedValue(err)

    render(<EditRecordPage params={{ entityId: 'custom%3Anotes', recordId: 'missing-404' }} />)

    const notFound = await screen.findByTestId('record-not-found')
    expect(notFound).toHaveTextContent('Record not found')
    expect(screen.getByRole('link', { name: 'Back to list' })).toHaveAttribute(
      'href',
      '/backend/entities/user/custom%3Anotes/records',
    )
    expect(screen.queryByTestId('crud-form')).not.toBeInTheDocument()
    expect(screen.queryByTestId('error-message')).not.toBeInTheDocument()
  })

  it('renders ErrorMessage and no CrudForm when API fails with a non-404 error', async () => {
    const err = Object.assign(new Error('Database unavailable'), { status: 500 })
    mockReadApiResultOrThrow.mockRejectedValue(err)

    render(<EditRecordPage params={{ entityId: 'custom%3Anotes', recordId: 'rec-err' }} />)

    const alert = await screen.findByTestId('error-message')
    expect(alert).toHaveTextContent('Database unavailable')
    expect(screen.queryByTestId('crud-form')).not.toBeInTheDocument()
    expect(screen.queryByTestId('record-not-found')).not.toBeInTheDocument()
  })

  it('renders RecordNotFoundState immediately without fetching when recordId is blank', async () => {
    render(<EditRecordPage params={{ entityId: 'custom%3Anotes', recordId: '' }} />)

    const notFound = await screen.findByTestId('record-not-found')
    expect(notFound).toHaveTextContent('Record not found')
    expect(mockReadApiResultOrThrow).not.toHaveBeenCalled()
    expect(screen.queryByTestId('loading-message')).not.toBeInTheDocument()
    expect(screen.queryByTestId('crud-form')).not.toBeInTheDocument()
  })

  it('renders CrudForm with loaded initialValues and optimisticLockUpdatedAt for a valid record', async () => {
    const record = {
      id: 'rec-valid',
      title: 'Existing title',
      updated_at: '2026-06-02T12:30:00.000Z',
    }
    mockReadApiResultOrThrow.mockResolvedValue({ items: [record] })

    render(<EditRecordPage params={{ entityId: 'custom%3Anotes', recordId: 'rec-valid' }} />)

    expect(await screen.findByTestId('crud-form')).toBeInTheDocument()
    expect(screen.queryByTestId('record-not-found')).not.toBeInTheDocument()
    expect(screen.queryByTestId('error-message')).not.toBeInTheDocument()

    expect(mockCrudFormProps).toHaveBeenLastCalledWith(
      expect.objectContaining({
        entityId: 'custom:notes',
        customEntity: true,
        initialValues: record,
        optimisticLockUpdatedAt: '2026-06-02T12:30:00.000Z',
        isLoading: false,
        backHref: '/backend/entities/user/custom%3Anotes/records',
      }),
    )
  })

  it('resets state and shows RecordNotFoundState when navigating from a valid record to a missing one', async () => {
    mockReadApiResultOrThrow
      .mockResolvedValueOnce({
        items: [{ id: 'rec-1', title: 'Live', updatedAt: '2026-06-01T10:00:00.000Z' }],
      })
      .mockResolvedValueOnce({ items: [] })

    const { rerender } = render(
      <EditRecordPage params={{ entityId: 'custom%3Anotes', recordId: 'rec-1' }} />,
    )

    expect(await screen.findByTestId('crud-form')).toBeInTheDocument()

    rerender(<EditRecordPage params={{ entityId: 'custom%3Anotes', recordId: 'rec-deleted' }} />)

    await waitFor(() => {
      expect(screen.getByTestId('record-not-found')).toBeInTheDocument()
    })
    expect(screen.queryByTestId('crud-form')).not.toBeInTheDocument()
  })
})

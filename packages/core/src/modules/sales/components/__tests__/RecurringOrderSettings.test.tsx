/** @jest-environment jsdom */
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { CrudField } from '@open-mercato/ui/backend/CrudForm'
import { RecurringOrderSettings } from '../RecurringOrderSettings'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { flash } from '@open-mercato/ui/backend/FlashMessages'

type MockFormProps = {
  fields: CrudField[]
  initialValues: Record<string, unknown>
  onSubmit: (values: Record<string, unknown>) => Promise<void>
}

const mockFormProps: { current: MockFormProps | null } = { current: null }
const mockTranslate = (key: string, fallback?: string) => fallback ?? key

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => mockTranslate }))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({ useOrganizationScopeVersion: () => 0 }))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ reportTelemetryError: jest.fn() }))
jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: MockFormProps) => {
    const [value, setValue] = React.useState<unknown>(props.initialValues.cancelSettlement)
    mockFormProps.current = props
    const field = props.fields[0]
    return (
      <div data-testid="mock-crud-form">
        <span id="settlement-label">{field.label}</span>
        {field.type === 'custom'
          ? field.component({ id: field.id, labelId: 'settlement-label', value, setValue })
          : null}
        <span data-testid="mock-crud-form-value">{String(value)}</span>
      </div>
    )
  },
}))
jest.mock('@open-mercato/ui/backend/detail', () => ({
  ...jest.requireActual<typeof import('@open-mercato/ui/backend/detail/LoadingMessage')>('@open-mercato/ui/backend/detail/LoadingMessage'),
  ...jest.requireActual<typeof import('@open-mercato/ui/backend/detail/ErrorMessage')>('@open-mercato/ui/backend/detail/ErrorMessage'),
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ readApiResultOrThrow: jest.fn() }))
jest.mock('@open-mercato/ui/backend/utils/crud', () => ({ updateCrud: jest.fn() }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

afterEach(() => {
  cleanup()
  jest.clearAllMocks()
  mockFormProps.current = null
})

it('shows translated loading feedback while the scoped settings read is pending', () => {
  jest.mocked(readApiResultOrThrow).mockReturnValue(new Promise(() => {}))
  render(<RecurringOrderSettings />)
  expect(screen.getByText('Loading recurring order settings…')).toBeVisible()
  expect(screen.getByRole('heading', { name: 'Recurring orders' })).toBeVisible()
  expect(readApiResultOrThrow).toHaveBeenCalledWith('/api/sales/settings/recurring', undefined, expect.any(Object))
})

it('pre-selects the stored settlement and passes updatedAt to the form for optimistic locking', async () => {
  jest.mocked(readApiResultOrThrow).mockResolvedValue({ cancelSettlement: 'credit_full', updatedAt: '2026-12-01T10:00:00.000Z' })
  render(<RecurringOrderSettings />)

  await screen.findByTestId('mock-crud-form')
  expect(mockFormProps.current?.initialValues).toEqual({ cancelSettlement: 'credit_full', updatedAt: '2026-12-01T10:00:00.000Z' })
  expect(screen.getByRole('radio', { name: 'Credit in full' })).toHaveAttribute('data-state', 'checked')
  expect(screen.getByText('Bill only the days served in the final period and credit the rest.')).toBeVisible()

  fireEvent.click(screen.getByRole('radio', { name: 'Prorate' }))
  expect(screen.getByTestId('mock-crud-form-value')).toHaveTextContent('prorate')
})

it('saves the settlement through updateCrud and reloads', async () => {
  jest.mocked(readApiResultOrThrow).mockResolvedValue({ cancelSettlement: 'keep', updatedAt: null })
  render(<RecurringOrderSettings />)
  await screen.findByTestId('mock-crud-form')

  await act(async () => {
    await mockFormProps.current!.onSubmit({ cancelSettlement: 'prorate', updatedAt: null })
  })

  expect(updateCrud).toHaveBeenCalledWith('sales/settings/recurring', { cancelSettlement: 'prorate' })
  expect(flash).toHaveBeenCalledWith('Recurring order settings saved.', 'success')
  await waitFor(() => expect(readApiResultOrThrow).toHaveBeenCalledTimes(2))
})

it('rejects an unknown settlement with a field error', async () => {
  jest.mocked(readApiResultOrThrow).mockResolvedValue({ cancelSettlement: 'keep', updatedAt: null })
  render(<RecurringOrderSettings />)
  await screen.findByTestId('mock-crud-form')

  await expect(mockFormProps.current!.onSubmit({ cancelSettlement: 'refund' })).rejects.toMatchObject({
    fieldErrors: { cancelSettlement: 'Choose how a cancelled recurring order is settled.' },
  })
  expect(updateCrud).not.toHaveBeenCalled()
})

it('offers a retry when the settings cannot be loaded', async () => {
  jest.mocked(readApiResultOrThrow).mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ cancelSettlement: 'keep', updatedAt: null })
  render(<RecurringOrderSettings />)

  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))

  await screen.findByTestId('mock-crud-form')
  expect(readApiResultOrThrow).toHaveBeenCalledTimes(2)
})

/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { WarehouseEditDialog, type WarehouseFormValues } from '../WarehouseEditDialog'

type CapturedForm = {
  onSubmit?: (values: WarehouseFormValues) => Promise<void>
}

const apiCallMock = jest.fn()
let capturedForm: CapturedForm | null = null

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: CapturedForm) => {
    capturedForm = props
    return null
  },
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async <T,>({ operation }: { operation: () => Promise<T> }) => operation(),
    retryLastMutation: async () => true,
  }),
}))

jest.mock('../warehouseFormOptions', () => ({
  loadCountryOptions: jest.fn(async () => []),
  loadTimezoneOptions: jest.fn(async () => []),
  countryOptionFromStored: (value: string) => ({ value: value.toUpperCase(), label: value }),
  timezoneOptionFromStored: (value: string) => ({ value, label: value }),
}))

const warehouseValues = {
  name: 'Main DC',
  code: 'MAIN',
  city: '',
  country: '',
  timezone: '',
  isPrimary: true,
  isActive: false,
} as WarehouseFormValues

function failedSave(status: number, body: Record<string, unknown>) {
  return { ok: false, status, response: new Response(JSON.stringify(body), { status }), result: body }
}

function renderCreateDialog(onOpenChange = jest.fn()) {
  renderWithProviders(<WarehouseEditDialog open onOpenChange={onOpenChange} mode="create" row={null} />)
  const onSubmit = capturedForm?.onSubmit
  if (!onSubmit) throw new Error('[internal] CrudForm onSubmit missing')
  return onSubmit
}

describe('WarehouseEditDialog save errors', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    capturedForm = null
  })

  it('rethrows field-level server errors so CrudForm shows them on the matching field', async () => {
    const onOpenChange = jest.fn()
    const onSubmit = renderCreateDialog(onOpenChange)
    apiCallMock.mockResolvedValueOnce(failedSave(400, {
      error: 'Invalid input',
      details: [{ code: 'custom', path: ['isPrimary'], message: 'Inactive warehouses cannot be marked as primary.' }],
    }))

    await expect(onSubmit(warehouseValues)).rejects.toMatchObject({
      details: [expect.objectContaining({ path: ['isPrimary'] })],
    })
    expect(flash).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('keeps the toast for errors that carry no field', async () => {
    const onSubmit = renderCreateDialog()
    apiCallMock.mockResolvedValueOnce(failedSave(403, {
      error: 'Forbidden',
      requiredFeatures: ['wms.manage_warehouses'],
    }))

    await expect(onSubmit(warehouseValues)).resolves.toBeUndefined()
    expect(flash).toHaveBeenCalledWith("You don't have permission to manage warehouses.", 'error')
  })
})

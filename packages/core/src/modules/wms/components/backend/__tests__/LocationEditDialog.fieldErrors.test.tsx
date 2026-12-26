/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { LocationEditDialog, type LocationFormValues } from '../LocationEditDialog'

type CapturedForm = {
  onSubmit?: (values: LocationFormValues) => Promise<void>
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

jest.mock('../wmsLookupLoaders', () => ({
  loadWarehouseOptions: jest.fn(async () => []),
}))

const locationValues: LocationFormValues = {
  warehouseId: '00000000-0000-4000-8000-000000000001',
  code: 'L'.repeat(121),
  type: 'bin',
  isActive: true,
}

function failedSave(status: number, body: Record<string, unknown>) {
  return { ok: false, status, response: new Response(JSON.stringify(body), { status }), result: body }
}

function renderCreateDialog(onOpenChange = jest.fn()) {
  renderWithProviders(<LocationEditDialog open onOpenChange={onOpenChange} mode="create" row={null} />)
  const onSubmit = capturedForm?.onSubmit
  if (!onSubmit) throw new Error('[internal] CrudForm onSubmit missing')
  return onSubmit
}

describe('LocationEditDialog save errors', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    capturedForm = null
  })

  it('rethrows field-level server errors so CrudForm shows them on the matching field', async () => {
    const onOpenChange = jest.fn()
    const onSubmit = renderCreateDialog(onOpenChange)
    apiCallMock.mockResolvedValueOnce(failedSave(400, {
      error: 'Invalid input',
      details: [{ code: 'too_big', path: ['code'], message: 'String must contain at most 120 character(s)' }],
    }))

    await expect(onSubmit(locationValues)).rejects.toMatchObject({
      details: [expect.objectContaining({ path: ['code'] })],
    })
    expect(flash).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('keeps the toast for errors that carry no field', async () => {
    const onSubmit = renderCreateDialog()
    apiCallMock.mockResolvedValueOnce(failedSave(403, {
      error: 'Forbidden',
      requiredFeatures: ['wms.manage_locations'],
    }))

    await expect(onSubmit(locationValues)).resolves.toBeUndefined()
    expect(flash).toHaveBeenCalledWith("You don't have permission to manage warehouse locations.", 'error')
  })
})

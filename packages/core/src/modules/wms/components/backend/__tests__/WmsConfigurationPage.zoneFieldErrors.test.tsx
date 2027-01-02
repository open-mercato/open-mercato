/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { QueryClient } from '@tanstack/react-query'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { ZoneSection } from '../WmsConfigurationPage'

type CapturedForm = {
  onSubmit?: (values: Record<string, unknown>) => Promise<void>
}

const apiCallMock = jest.fn()
const capturedForms: CapturedForm[] = []

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ actions }: { actions?: React.ReactNode }) => <div data-testid="data-table">{actions}</div>,
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: CapturedForm) => {
    capturedForms.push(props)
    return <div data-testid="crud-form" />
  },
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('../useWmsInventoryMutationAccess', () => ({
  useWmsInventoryMutationAccess: () => ({ canManageZones: true }),
}))

jest.mock('../LocationEditDialog', () => ({ LocationEditDialog: () => null }))
jest.mock('../WarehouseEditDialog', () => ({ WarehouseEditDialog: () => null }))

jest.mock('../wmsLookupLoaders', () => ({
  buildQuery: () => '',
  loadCatalogVariantOptions: jest.fn(async () => []),
  loadWarehouseOptions: jest.fn(async () => []),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async <T,>({ operation }: { operation: () => Promise<T> }) => operation(),
    retryLastMutation: async () => true,
  }),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(async () => true), ConfirmDialogElement: null }),
}))

const zoneValues = {
  warehouseId: '00000000-0000-4000-8000-000000000001',
  code: 'Z'.repeat(81),
  name: 'Picking',
  priority: 1,
}

function failedSave(status: number, body: Record<string, unknown>) {
  return { ok: false, status, response: new Response(JSON.stringify(body), { status }), result: body }
}

async function openCreateDialog(): Promise<NonNullable<CapturedForm['onSubmit']>> {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  renderWithProviders(<ZoneSection />, { queryClient })
  fireEvent.click(await screen.findByRole('button', { name: 'Add zone' }))
  await screen.findByTestId('crud-form')
  const onSubmit = capturedForms[capturedForms.length - 1]?.onSubmit
  if (!onSubmit) throw new Error('[internal] CrudForm onSubmit missing')
  return onSubmit
}

describe('ZoneSection save errors', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    capturedForms.length = 0
    apiCallMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method) return { ok: true, status: 200, result: { id: 'zone-1' } }
      return { ok: true, status: 200, result: { items: [], total: 0, totalPages: 1 } }
    })
  })

  it('rethrows field-level server errors so CrudForm shows them on the matching field', async () => {
    const onSubmit = await openCreateDialog()
    apiCallMock.mockResolvedValueOnce(failedSave(400, {
      error: 'Invalid input',
      details: [{ code: 'too_big', path: ['code'], message: 'String must contain at most 80 character(s)' }],
    }))

    await expect(onSubmit(zoneValues)).rejects.toMatchObject({
      details: [expect.objectContaining({ path: ['code'] })],
    })
    expect(flash).not.toHaveBeenCalled()
  })

  it('keeps the toast for errors that carry no field', async () => {
    const onSubmit = await openCreateDialog()
    apiCallMock.mockResolvedValueOnce(failedSave(403, {
      error: 'Forbidden',
      requiredFeatures: ['wms.manage_zones'],
    }))

    await expect(onSubmit(zoneValues)).resolves.toBeUndefined()
    expect(flash).toHaveBeenCalledWith("You don't have permission to manage warehouse zones.", 'error')
  })
})

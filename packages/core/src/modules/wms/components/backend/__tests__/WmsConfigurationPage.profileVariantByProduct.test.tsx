/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { QueryClient } from '@tanstack/react-query'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { InventoryProfilesSection } from '../WmsConfigurationPage'

type TableProps = {
  data?: Array<Record<string, unknown>>
  actions?: React.ReactNode
  rowActions?: (row: Record<string, unknown>) => React.ReactNode
}

const apiCallMock = jest.fn()

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => '/backend/config/wms',
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ data, actions, rowActions }: TableProps) => (
    <div>
      {actions}
      {(data ?? []).map((row) => <div key={String(row.id)}>{rowActions?.(row)}</div>)}
    </div>
  ),
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: { items: Array<{ id: string; label: string; onSelect?: () => void }> }) => (
    <>
      {items.map((item) => <button key={item.id} type="button" onClick={item.onSelect}>{item.label}</button>)}
    </>
  ),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'),
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('../useWmsInventoryMutationAccess', () => ({
  useWmsInventoryMutationAccess: () => ({ canManage: true }),
}))

const SHIRT = { id: '11111111-1111-4111-8111-111111111111', title: 'Shirt' }
const MUG = { id: '22222222-2222-4222-8222-222222222222', title: 'Mug' }
const SHIRT_VARIANT = { id: '33333333-3333-4333-8333-333333333333', sku: 'SHIRT-RED', name: 'Red shirt' }
const MUG_VARIANT = { id: '44444444-4444-4444-8444-444444444444', sku: 'MUG-BLUE', name: 'Blue mug' }
const VARIANTS_BY_PRODUCT: Record<string, unknown[]> = {
  [SHIRT.id]: [SHIRT_VARIANT],
  [MUG.id]: [MUG_VARIANT],
}
const PROFILE_ROW = {
  id: '55555555-5555-4555-8555-555555555555',
  catalog_product_id: SHIRT.id,
  catalog_variant_id: SHIRT_VARIANT.id,
  product_title: SHIRT.title,
  variant_sku: SHIRT_VARIANT.sku,
  default_uom: 'pcs',
  default_strategy: 'fifo',
}

function ok(items: unknown[]) {
  return { ok: true, status: 200, result: { items, total: items.length, totalPages: 1 }, response: new Response() }
}

async function openDialog(buttonName: string) {
  renderWithProviders(<InventoryProfilesSection />, {
    queryClient: new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }),
  })
  fireEvent.click(await screen.findByRole('button', { name: buttonName }))
  return screen.findByRole('dialog')
}

function comboboxInput(dialog: HTMLElement, fieldId: string): HTMLInputElement {
  const input = dialog.querySelector<HTMLInputElement>(`[data-crud-field-id="${fieldId}"] input`)
  if (!input) throw new Error(`[internal] missing combobox ${fieldId}`)
  return input
}

async function pick(dialog: HTMLElement, fieldId: string, label: string) {
  const input = comboboxInput(dialog, fieldId)
  await act(async () => {
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: label } })
  })
  const option = await screen.findByRole('option', { name: new RegExp(label) })
  await act(async () => {
    fireEvent.mouseDown(option)
    fireEvent.click(option)
  })
  await waitFor(() => expect(comboboxInput(dialog, fieldId).value).toBe(label))
}

describe('inventory profile dialog variant picker', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
    apiCallMock.mockImplementation(async (url: string) => {
      const { pathname, searchParams } = new URL(url, 'http://localhost')
      if (pathname === '/api/wms/inventory-profiles') return ok([PROFILE_ROW])
      if (pathname === '/api/catalog/products') return ok([SHIRT, MUG])
      if (pathname === '/api/wms/catalog-variant-labels') {
        const productId = searchParams.get('productId')
        return ok(productId ? VARIANTS_BY_PRODUCT[productId] ?? [] : [SHIRT_VARIANT, MUG_VARIANT])
      }
      return ok([])
    })
  })

  it('stays disabled until a product is chosen, then offers only that product\'s variants', async () => {
    const dialog = await openDialog('Add profile')
    expect(comboboxInput(dialog, 'catalogVariantId').disabled).toBe(true)

    await pick(dialog, 'catalogProductId', SHIRT.title)
    const variantInput = comboboxInput(dialog, 'catalogVariantId')
    expect(variantInput.disabled).toBe(false)
    await act(async () => { fireEvent.focus(variantInput) })

    expect(await screen.findByRole('option', { name: /SHIRT-RED/ })).toBeTruthy()
    expect(screen.queryByRole('option', { name: /MUG-BLUE/ })).toBeNull()
  })

  it('clears the variant when the product of an existing profile changes', async () => {
    const dialog = await openDialog('Edit')
    await waitFor(() => expect(comboboxInput(dialog, 'catalogProductId').value).toBe(SHIRT.title))
    expect(comboboxInput(dialog, 'catalogVariantId').value).toBe(SHIRT_VARIANT.sku)

    await pick(dialog, 'catalogProductId', MUG.title)
    expect(comboboxInput(dialog, 'catalogVariantId').value).toBe('')

    await act(async () => { fireEvent.focus(comboboxInput(dialog, 'catalogVariantId')) })
    expect(await screen.findByRole('option', { name: /MUG-BLUE/ })).toBeTruthy()
    expect(screen.queryByRole('option', { name: /SHIRT-RED/ })).toBeNull()
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeTruthy()
  })
})

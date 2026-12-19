/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import enDict from '../../../../i18n/en.json'
import { ScopeFields, type PolicyScope } from '../ScopeFields'

const apiCallMock = jest.fn()
const useModuleEnabledMock = jest.fn<boolean | null, [string]>(() => true)

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('@open-mercato/ui/backend/modules/useModuleEnabled', () => ({
  useModuleEnabled: (moduleId: string) => useModuleEnabledMock(moduleId),
}))

const PRODUCT_ID = '11111111-1111-4111-8111-111111111111'
const VARIANT_ID = '22222222-2222-4222-8222-222222222222'

function ControlledScopeFields({ initial = { productId: '', variantId: '', storeId: '' } }: { initial?: PolicyScope }) {
  const [scope, setScope] = React.useState<PolicyScope>(initial)
  return (
    <div>
      <ScopeFields value={scope} onChange={setScope} />
      <output data-testid="scope-state">{JSON.stringify(scope)}</output>
    </div>
  )
}

describe('ScopeFields (#12079)', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
    useModuleEnabledMock.mockReset()
    useModuleEnabledMock.mockReturnValue(true)
  })

  it('searches products by name/SKU, selects the product UUID, and clears stale variantId', async () => {
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/catalog/products?')) {
        return {
          ok: true,
          status: 200,
          result: { items: [{ id: PRODUCT_ID, title: 'Wireless Mouse', sku: 'WM-01' }] },
        }
      }
      return { ok: true, status: 200, result: { items: [] } }
    })

    renderWithProviders(
      <ControlledScopeFields initial={{ productId: '', variantId: VARIANT_ID, storeId: '' }} />,
      { dict: enDict as Record<string, string> },
    )

    const productInput = screen.getByLabelText(enDict['availability.policies.form.field.productId'])
    fireEvent.focus(productInput)
    fireEvent.change(productInput, { target: { value: 'Wireless' } })

    const option = await screen.findByText('Wireless Mouse (WM-01)')
    fireEvent.mouseDown(option)
    fireEvent.click(option)

    await waitFor(() => {
      const state = JSON.parse(screen.getByTestId('scope-state').textContent || '{}') as PolicyScope
      expect(state.productId).toBe(PRODUCT_ID)
      expect(state.variantId).toBe('')
    })
  })

  it('shows a field-level validation message when a non-UUID product name is typed', () => {
    renderWithProviders(
      <ControlledScopeFields initial={{ productId: 'Wireless Mouse', variantId: '', storeId: '' }} />,
      { dict: enDict as Record<string, string> },
    )

    expect(screen.getByRole('alert')).toHaveTextContent(
      enDict['availability.policies.form.field.productId.invalidUuid'],
    )
  })

  it('queries /api/catalog/products with ?id=<uuid> when a raw product UUID is pasted', async () => {
    apiCallMock.mockResolvedValue({
      ok: true,
      status: 200,
      result: { items: [{ id: PRODUCT_ID, title: 'Pasted Product', sku: 'PP-1' }] },
    })

    renderWithProviders(<ControlledScopeFields />, { dict: enDict as Record<string, string> })
    const productInput = screen.getByLabelText(enDict['availability.policies.form.field.productId'])
    fireEvent.change(productInput, { target: { value: PRODUCT_ID } })

    await waitFor(() => {
      expect(apiCallMock).toHaveBeenCalledWith(
        expect.stringContaining(`/api/catalog/products?id=${PRODUCT_ID}`),
        undefined,
        expect.any(Object),
      )
    })
  })

  it('does not select a stale option on Enter while a new search query is still debouncing', async () => {
    const OTHER_ID = '33333333-3333-4333-8333-333333333333'
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.includes('search=Keyboard')) {
        return { ok: true, status: 200, result: { items: [{ id: PRODUCT_ID, title: 'Keyboard', sku: 'KB-1' }] } }
      }
      return { ok: true, status: 200, result: { items: [{ id: OTHER_ID, title: 'Aurora Dress', sku: 'AD-1' }] } }
    })

    renderWithProviders(<ControlledScopeFields />, { dict: enDict as Record<string, string> })
    const productInput = screen.getByLabelText(enDict['availability.policies.form.field.productId'])
    fireEvent.focus(productInput)
    await screen.findByText('Aurora Dress (AD-1)')

    // Type a new query and press Enter immediately before the debounced search resolves
    fireEvent.change(productInput, { target: { value: 'Keyboard' } })
    fireEvent.keyDown(productInput, { key: 'Enter' })

    const stateBefore = JSON.parse(screen.getByTestId('scope-state').textContent || '{}') as PolicyScope
    expect(stateBefore.productId).toBe('Keyboard')
    expect(stateBefore.productId).not.toBe(OTHER_ID)

    // Once the filtered results arrive, Enter selects the matched product
    await screen.findByText('Keyboard (KB-1)')
    fireEvent.keyDown(productInput, { key: 'Enter' })
    await waitFor(() => {
      const stateAfter = JSON.parse(screen.getByTestId('scope-state').textContent || '{}') as PolicyScope
      expect(stateAfter.productId).toBe(PRODUCT_ID)
    })
  })

  it('degrades to plain UUID inputs without /api/catalog/* requests when catalog module is disabled', () => {
    useModuleEnabledMock.mockImplementation((moduleId) => (moduleId === 'catalog' ? false : true))

    renderWithProviders(
      <ControlledScopeFields initial={{ productId: PRODUCT_ID, variantId: '', storeId: '' }} />,
      { dict: enDict as Record<string, string> },
    )

    const productInput = screen.getByLabelText(enDict['availability.policies.form.field.productId'])
    const variantInput = screen.getByLabelText(enDict['availability.policies.form.field.variantId'])

    expect(productInput).not.toHaveAttribute('role', 'combobox')
    expect(productInput).toHaveAttribute('placeholder', enDict['availability.policies.form.field.productId.uuidPlaceholder'])
    expect(variantInput).not.toHaveAttribute('role', 'combobox')
    expect(variantInput).toHaveAttribute('placeholder', enDict['availability.policies.form.field.variantId.placeholder'])

    fireEvent.focus(productInput)
    fireEvent.click(productInput)
    fireEvent.keyDown(productInput, { key: 'ArrowDown' })
    fireEvent.change(variantInput, { target: { value: VARIANT_ID } })
    fireEvent.focus(variantInput)
    fireEvent.click(variantInput)
    fireEvent.keyDown(variantInput, { key: 'ArrowDown' })

    expect(apiCallMock).not.toHaveBeenCalled()
    expect(screen.queryByRole('listbox')).toBeNull()
    const state = JSON.parse(screen.getByTestId('scope-state').textContent || '{}') as PolicyScope
    expect(state.productId).toBe(PRODUCT_ID)
    expect(state.variantId).toBe(VARIANT_ID)
  })

  it('invalidates an in-flight request A immediately when query B is typed before debounce fires', async () => {
    const STALE_ID = '44444444-4444-4444-8444-444444444444'
    let resolveA!: (value: unknown) => void
    const deferredA = new Promise((resolve) => {
      resolveA = resolve
    })
    apiCallMock.mockImplementation((url: string) => {
      if (url.includes('search=Keyboard')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          result: { items: [{ id: PRODUCT_ID, title: 'Keyboard', sku: 'KB-1' }] },
        })
      }
      return deferredA
    })

    renderWithProviders(<ControlledScopeFields />, { dict: enDict as Record<string, string> })
    const productInput = screen.getByLabelText(enDict['availability.policies.form.field.productId'])

    // Start in-flight request A on focus, then type B before A resolves
    fireEvent.focus(productInput)
    expect(apiCallMock).toHaveBeenCalledTimes(1)

    fireEvent.change(productInput, { target: { value: 'Keyboard' } })

    // Resolve stale request A during B's 150ms debounce window
    resolveA({
      ok: true,
      status: 200,
      result: { items: [{ id: STALE_ID, title: 'Stale Product A', sku: 'A-1' }] },
    })
    await Promise.resolve()
    await Promise.resolve()

    // Pressing Enter must NOT select A's UUID, and A's option must not be restored
    fireEvent.keyDown(productInput, { key: 'Enter' })
    expect(screen.queryByText('Stale Product A (A-1)')).toBeNull()
    const stateDuringDebounce = JSON.parse(screen.getByTestId('scope-state').textContent || '{}') as PolicyScope
    expect(stateDuringDebounce.productId).toBe('Keyboard')
    expect(stateDuringDebounce.productId).not.toBe(STALE_ID)

    // Once B's debounced search resolves, Enter selects B's UUID
    await screen.findByText('Keyboard (KB-1)')
    fireEvent.keyDown(productInput, { key: 'Enter' })
    await waitFor(() => {
      const stateAfterB = JSON.parse(screen.getByTestId('scope-state').textContent || '{}') as PolicyScope
      expect(stateAfterB.productId).toBe(PRODUCT_ID)
    })
  })
})

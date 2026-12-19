/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import enDict from '../../../../i18n/en.json'
import { ScopeFields, type PolicyScope } from '../ScopeFields'

const apiCallMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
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
})

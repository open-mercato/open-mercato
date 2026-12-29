/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageHeader: ({ title }: { title: string }) => <div data-slot="page-header"><h1>{title}</h1></div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

import enDict from '../../../../i18n/en.json'
import AvailabilityCheckPage from '../page'

function closestLiveRegion(element: HTMLElement): HTMLElement | null {
  return element.closest<HTMLElement>('[role="alert"], [role="status"], [role="log"], [aria-live]')
}

function renderPage() {
  return renderWithProviders(<AvailabilityCheckPage />, { dict: enDict as Record<string, string> })
}

function submitCheck(productId: string, quantity = 1) {
  fireEvent.change(screen.getByLabelText(enDict['availability.policies.form.field.productId']), {
    target: { value: productId },
  })
  fireEvent.change(screen.getByRole('spinbutton', { name: enDict['availability.check.field.quantity'] }), {
    target: { value: String(quantity) },
  })
  fireEvent.click(screen.getByRole('button', { name: enDict['availability.check.action.run'] }))
}

const untrackedAvailability = {
  state: 'not_tracked',
  availableQuantity: null,
  leadTimeDays: null,
  releaseAt: null,
  isAuthoritative: true,
  policySourceId: null,
}

const orderQuantityPolicy = {
  minOrderQuantity: { value: 2, policySourceId: 'policy-1' },
  maxOrderQuantity: { value: 10, policySourceId: 'policy-1' },
  quantityIncrement: { value: 2, policySourceId: 'policy-1' },
}

describe('AvailabilityCheckPage', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
  })

  it('announces a server error through an alert region', async () => {
    apiCallMock.mockResolvedValue({ ok: false, status: 400, result: { error: 'Variant does not belong to the product.' } })
    renderPage()
    submitCheck('product-1')

    const error = await screen.findByTestId('availability-check-error')
    const alert = screen.getByRole('alert')
    expect(error.contains(alert)).toBe(true)
    expect(alert).toHaveTextContent('Variant does not belong to the product.')
  })

  it('announces a local validation error through an alert region', () => {
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: enDict['availability.check.action.run'] }))

    expect(screen.getByRole('alert')).toHaveTextContent(enDict['availability.check.errors.productRequired'])
  })

  it('renders the result inside a polite status region that exists before the check runs', async () => {
    renderPage()
    const region = screen.getByRole('status')
    expect(region).toHaveAttribute('aria-live', 'polite')
    expect(region).toBeEmptyDOMElement()

    apiCallMock.mockResolvedValue({
      ok: true,
      status: 200,
      result: {
        availability: {
          state: 'in_stock',
          availableQuantity: 5,
          canFulfil: true,
          leadTimeDays: null,
          releaseAt: null,
          isAuthoritative: true,
          policySourceId: null,
        },
        policyTrace: null,
      },
    })
    submitCheck('product-1')

    const result = await screen.findByTestId('availability-check-result')
    await waitFor(() => expect(closestLiveRegion(result)).toBe(region))
    expect(region).toHaveTextContent(enDict['availability.states.in_stock'])
  })

  it.each([
    [1, 'The requested quantity must be at least 2.'],
    [12, 'The requested quantity must be at most 10.'],
    [3, 'The requested quantity must be a multiple of 2.'],
  ])('explains why quantity %i was refused for an untracked item', async (quantity, explanation) => {
    apiCallMock.mockResolvedValue({
      ok: true,
      result: {
        availability: { ...untrackedAvailability, canFulfil: false },
        policyTrace: orderQuantityPolicy,
      },
    })
    renderPage()
    submitCheck('product-1', quantity)

    const result = await screen.findByTestId('availability-check-result')
    expect(closestLiveRegion(result)).toHaveTextContent(explanation)
    expect(result).toHaveTextContent('Stock levels are untracked for this item.')
    expect(result).not.toHaveTextContent('always purchasable')

    fireEvent.change(screen.getByRole('spinbutton', { name: enDict['availability.check.field.quantity'] }), {
      target: { value: '4' },
    })
    expect(result).toHaveTextContent(explanation)
  })

  it('shows only the stock-tracking explanation when the checked quantity can be fulfilled', async () => {
    apiCallMock.mockResolvedValue({
      ok: true,
      result: {
        availability: { ...untrackedAvailability, canFulfil: true },
        policyTrace: orderQuantityPolicy,
      },
    })
    renderPage()
    submitCheck('product-1', 4)

    const result = await screen.findByTestId('availability-check-result')
    expect(result).toHaveTextContent('Stock levels are untracked for this item.')
    expect(result).not.toHaveTextContent('The requested quantity must')
  })

  it('replaces a generic 400 Invalid request with product UUID guidance when a product name is submitted (#12079)', async () => {
    apiCallMock.mockImplementation(async (url: string) => {
      if (url === '/api/availability/check') {
        return { ok: false, status: 400, result: { error: enDict['availability.errors.invalidCheckRequest'] } }
      }
      return { ok: true, status: 200, result: { items: [] } }
    })
    renderPage()
    submitCheck('Wireless Mouse')

    const error = await screen.findByTestId('availability-check-error')
    expect(error).toHaveTextContent(enDict['availability.policies.form.field.productId.invalidUuid'])
  })
})

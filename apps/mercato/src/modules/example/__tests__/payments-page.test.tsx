/** @jest-environment jsdom */
import * as React from 'react'
import { screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const mockApiCall = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: (...args: unknown[]) => mockApiCall(...args) }))
jest.mock('@open-mercato/ui/backend/WebhookSetupGuide', () => ({ WebhookSetupGuide: () => null }))
jest.mock('@open-mercato/gateway-stripe/modules/gateway_stripe/webhook-guide', () => ({ stripeWebhookSetupGuide: {} }))
jest.mock('@stripe/react-stripe-js', () => ({ CardElement: () => null, Elements: () => null, useElements: () => null, useStripe: () => null }))
jest.mock('@stripe/stripe-js', () => ({ loadStripe: jest.fn() }))

import PaymentGatewayDemoPage from '../backend/payments/page'

const MOCK_PROVIDER_URL = '/api/payment_gateways/providers/mock'

function renderPage(mockProviderStatus: number) {
  mockApiCall.mockImplementation(async (url: string) => {
    const status = url === MOCK_PROVIDER_URL ? mockProviderStatus : 200
    return { ok: status === 200, status, result: null }
  })
  renderWithProviders(<PaymentGatewayDemoPage />)
}

describe('payment gateway demo page', () => {
  it('offers the mock gateway while it is registered', async () => {
    renderPage(200)
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledWith(MOCK_PROVIDER_URL, expect.anything()))

    expect(screen.getByRole('button', { name: 'Pay with Mock Gateway' })).toBeEnabled()
    expect(screen.getByText('Mock Gateway (No Configuration Needed)')).toBeInTheDocument()
  })

  it('offers only the other gateways when the mock gateway is not registered', async () => {
    renderPage(404)

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Pay with Mock Gateway' })).toBeNull())
    expect(screen.queryByText('Mock Gateway (No Configuration Needed)')).toBeNull()
    expect(screen.getByRole('button', { name: 'Pay with Stripe' })).toBeInTheDocument()
  })
})

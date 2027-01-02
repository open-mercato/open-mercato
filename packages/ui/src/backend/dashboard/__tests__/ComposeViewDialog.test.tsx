/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const mockApiCall = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'),
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))
jest.mock('@open-mercato/shared/lib/logger', () => {
  const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), child: () => logger }
  return { createLogger: () => logger }
})

import { ComposeViewDialog } from '../v2/ComposeViewDialog'

const dict = { 'dashboard.v2.compose.error': 'The view could not be composed' }

function renderDialog() {
  renderWithProviders(
    <ComposeViewDialog open onOpenChange={jest.fn()} catalog={[]} titleFor={(meta) => meta.id} onApply={jest.fn()} initialGoal="Morning sales" />,
    { dict },
  )
}

describe('ComposeViewDialog', () => {
  it('shows the message of the response when the request limit is reached', async () => {
    mockApiCall.mockResolvedValue({ ok: false, status: 429, result: { error: 'Too many requests, try again in a minute' } })
    renderDialog()

    expect(await screen.findByText('Too many requests, try again in a minute')).toBeInTheDocument()
    expect(screen.queryByText('The view could not be composed')).toBeNull()
  })

  it.each([
    [500, { error: 'Internal error' }],
    [429, null],
  ])('shows the generic message for status %s with body %j', async (status, result) => {
    mockApiCall.mockResolvedValue({ ok: false, status, result })
    renderDialog()

    expect(await screen.findByText('The view could not be composed')).toBeInTheDocument()
  })
})

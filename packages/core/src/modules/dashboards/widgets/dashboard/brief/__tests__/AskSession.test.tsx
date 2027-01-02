/** @jest-environment jsdom */
import * as React from 'react'
import { render, screen } from '@testing-library/react'

const mockApiFetch = jest.fn()
const mockCatalog = { catalog: [], loading: false, error: false, reload: jest.fn() }

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string) => key
  return { useLocale: () => 'en-GB', useT: () => translate }
})
jest.mock('@open-mercato/shared/lib/logger', () => {
  const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), child: () => logger }
  return { createLogger: () => logger }
})
jest.mock('@open-mercato/ui/backend/utils/api', () => ({ apiFetch: (...args: unknown[]) => mockApiFetch(...args) }))
jest.mock('@open-mercato/ui/backend/charts', () => ({ MetricDelta: () => null, TileHeader: () => null, relativeChange: () => null }))
jest.mock('../../custom-metric/lib', () => ({ useCustomMetricCatalog: () => mockCatalog }))
jest.mock('../../generated-view/registry', () => ({ GenerativeCanvas: () => null }))

import { AskSession } from '../AskSession'

function respond(status: number, body: string) {
  mockApiFetch.mockResolvedValue({ ok: false, status, body: null, headers: new Headers(), text: async () => body })
  render(<AskSession initialGoal="Revenue by channel" context={{ userId: 'user-1' }} refreshToken={0} onExit={jest.fn()} />)
}

describe('AskSession', () => {
  it('shows the message of the response when the request limit is reached', async () => {
    respond(429, JSON.stringify({ error: 'Too many requests, try again in a minute' }))

    expect(await screen.findByText('Too many requests, try again in a minute')).toBeInTheDocument()
    expect(screen.queryByText('dashboards.widgets.ask.error')).toBeNull()
  })

  it.each([
    [500, JSON.stringify({ error: 'Internal error' })],
    [429, ''],
  ])('shows the generic message for status %s with body %j', async (status, body) => {
    respond(status, body)

    expect(await screen.findByText('dashboards.widgets.ask.error')).toBeInTheDocument()
  })
})

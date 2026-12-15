/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { TriggerStatusPanel } from '../TriggerStatusPanel'

const mockApiCall = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string, params?: Record<string, unknown>) => {
    let text = fallback ?? _key
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replace(`{${k}}`, String(v))
      }
    }
    return text
  },
}))

jest.mock('@open-mercato/shared/lib/time', () => ({
  formatDateTime: (value: string) => `formatted:${value}`,
}))

describe('TriggerStatusPanel', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('renders healthy status with provider metadata and refreshes with ?fresh=1 on click', async () => {
    mockApiCall
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        result: {
          provider: 'open-mercato/bullmq',
          mode: 'default',
          state: 'healthy',
          observedAt: '2026-12-11T12:00:00.000Z',
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        result: {
          provider: 'open-mercato/postgres',
          mode: 'explicit',
          state: 'degraded',
          observedAt: '2026-12-11T12:05:00.000Z',
          reasonCode: 'attention_required',
        },
      })

    render(<TriggerStatusPanel />)

    expect(await screen.findByText('Healthy')).toBeTruthy()
    expect(screen.getByText('Provider: open-mercato/bullmq · Mode: Default')).toBeTruthy()
    expect(screen.getByText('Last checked formatted:2026-12-11T12:00:00.000Z')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()

    expect(mockApiCall).toHaveBeenCalledWith(
      '/api/scheduler/trigger-status',
      expect.objectContaining({
        headers: {
          'x-om-unauthorized-redirect': '0',
          'x-om-forbidden-redirect': '0',
        },
      }),
    )

    fireEvent.click(screen.getByRole('button', { name: /Refresh status/i }))

    expect(await screen.findByText('Degraded')).toBeTruthy()
    expect(screen.getByText('Provider: open-mercato/postgres · Mode: Explicit')).toBeTruthy()
    expect(screen.getByText('Recurring trigger delivery needs attention')).toBeTruthy()
    expect(screen.getByText('Reason code: attention_required')).toBeTruthy()
    expect(mockApiCall).toHaveBeenLastCalledWith(
      '/api/scheduler/trigger-status?fresh=1',
      expect.any(Object),
    )
  })

  it('hides itself completely on 401 or 403 responses without rendering unknown fallback', async () => {
    mockApiCall.mockResolvedValueOnce({
      ok: false,
      status: 403,
      result: { error: 'Access denied' },
    })

    const { container } = render(<TriggerStatusPanel />)

    await waitFor(() => {
      expect(container.firstChild).toBeNull()
    })
  })

  it('renders local unknown state on 5xx failure while keeping refresh actionable', async () => {
    mockApiCall.mockResolvedValueOnce({
      ok: false,
      status: 503,
      result: { error: 'Service unavailable' },
    })

    render(<TriggerStatusPanel />)

    expect(await screen.findByText('Unknown')).toBeTruthy()
    expect(screen.getByText('Unable to verify recurring trigger status')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Refresh status/i })).toBeTruthy()
  })
})

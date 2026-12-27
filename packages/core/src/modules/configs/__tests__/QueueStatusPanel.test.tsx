/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { QueueStatusPanel } from '../components/QueueStatusPanel'
import type { QueueStatusSnapshot } from '../lib/queue-status.types'

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  // Stable identity, like the real provider's `t` — the panel reloads whenever `t` changes.
  const t = (key: string, fallback?: string, vars?: Record<string, unknown>) => {
    let text = fallback ?? key
    for (const [name, value] of Object.entries(vars ?? {})) text = text.replace(`{{${name}}}`, String(value))
    return text
  }
  return { useT: () => t, useLocale: () => 'en' }
})

const readApiResultOrThrow = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrow(...args),
}))

function snapshot(overrides: Partial<QueueStatusSnapshot['queues'][number]> = {}, canInspectPayloads = true): QueueStatusSnapshot {
  return {
    generatedAt: '2026-10-26T10:00:00.000Z',
    filter: { queue: null, type: null },
    canInspectPayloads,
    queues: [{
      queue: 'q1',
      workerIds: ['mod:worker'],
      concurrency: 1,
      strategy: 'async',
      fidelity: 'exact',
      counts: { waiting: 0, active: 0, completed: 0, failed: 1 },
      failedJobs: [{ id: 'failed-1', queue: 'q1', type: 'index', errorCode: 'queue.handler_error', attemptsMade: 3, failedAt: 1_700_000_000_000 }],
      failedJobsUnavailable: false,
      inFlight: [],
      agedWaiting: [],
      agedDelayed: [],
      inFlightUnavailable: false,
      ...overrides,
    }],
  }
}

function mockApi(status: QueueStatusSnapshot | Error) {
  readApiResultOrThrow.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/configs/queues-status/jobs')) {
      return {
        crossTenant: false,
        jobs: [{ id: 'failed-1', queue: 'q1', state: 'failed', tenantId: 't1', failedReason: 'boom', data: { ok: true } }],
      }
    }
    if (status instanceof Error) throw status
    return status
  })
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe('QueueStatusPanel', () => {
  it('opens the inspector from a failed row with Enter and with Space (default prevented), then closes it with Escape and returns focus', async () => {
    mockApi(snapshot())
    render(<QueueStatusPanel />)

    const row = await screen.findByRole('button', { name: /failed-1/ })
    row.focus()
    // fireEvent returns false when the handler called preventDefault (Space must not scroll the page).
    expect(fireEvent.keyDown(row, { key: ' ' })).toBe(false)
    expect(await screen.findByText('Job Inspector')).toBeTruthy()
    // The failure reason comes through the inspector (redacted server-side).
    expect(await screen.findByText('boom')).toBeTruthy()

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByText('Job Inspector')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(row))

    fireEvent.keyDown(row, { key: 'Enter' })
    expect(await screen.findByText('Job Inspector')).toBeTruthy()
  })

  it('does not make rows interactive without the inspect_payloads feature', async () => {
    mockApi(snapshot({}, false))
    render(<QueueStatusPanel />)

    await screen.findByText('failed-1')
    expect(screen.queryByRole('button', { name: /failed-1/ })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Recent jobs in q1' })).toBeNull()
  })

  it('shows the safe failure code label, never raw failure text', async () => {
    mockApi(snapshot())
    render(<QueueStatusPanel />)

    expect(await screen.findByText('queue.handler_error')).toBeTruthy()
  })

  it('ends in an error state with a retry — not a permanent spinner — when the status request fails', async () => {
    mockApi(new Error('Request aborted'))
    render(<QueueStatusPanel />)

    expect(await screen.findByText('Request aborted')).toBeTruthy()
    expect(screen.queryByText('Loading queue status…')).toBeNull()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  })

  it('renders the stable per-queue error code as a message, with the queue still on screen', async () => {
    mockApi(snapshot({ error: 'queue_unavailable', failedJobs: undefined, failedJobsUnavailable: true, inFlightUnavailable: true }))
    render(<QueueStatusPanel />)

    expect(await screen.findByRole('heading', { name: 'q1' })).toBeTruthy()
    // The i18n mock returns the fallback, which is the generic read-failure copy.
    expect(await screen.findByText('Queue status could not be read.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Recent jobs in q1' })).toBeNull()
  })

  it('renders Polish count labels in a wrapping layout without squeezing them into 5 fixed columns', async () => {
    const plMap: Record<string, string> = {
      'configs.queuesStatus.counts.waiting': 'czekające',
      'configs.queuesStatus.counts.active': 'aktywne',
      'configs.queuesStatus.counts.completed': 'zakończone',
      'configs.queuesStatus.counts.failed': 'nieudane',
      'configs.queuesStatus.counts.delayed': 'opóźnione',
    }
    const i18n = jest.requireMock('@open-mercato/shared/lib/i18n/context') as { useT: () => unknown }
    const origUseT = i18n.useT
    const plT = (key: string, fallback?: string, vars?: Record<string, unknown>) => {
      let text = plMap[key] ?? fallback ?? key
      for (const [name, value] of Object.entries(vars ?? {})) text = text.replace(`{{${name}}}`, String(value))
      return text
    }
    i18n.useT = () => plT
    try {
      mockApi(snapshot({ counts: { waiting: 12, active: 3, completed: 99, failed: 1, delayed: 4 } }))
      render(<QueueStatusPanel />)

      const completed = await screen.findByText('zakończone')
      expect(screen.getByText('czekające')).toBeTruthy()
      expect(screen.getByText('aktywne')).toBeTruthy()
      expect(screen.getByText('nieudane')).toBeTruthy()
      expect(screen.getByText('opóźnione')).toBeTruthy()
      expect(completed.className).toContain('whitespace-normal')
      expect(completed.className).toContain('max-w-full')

      const tile = completed.parentElement!
      expect(tile.className).toContain('min-w-fit')
      expect(tile.className).not.toContain('flex-1')
      expect(tile.parentElement!.className).toContain('flex-wrap')
      expect(tile.parentElement!.className).not.toContain('sm:grid-cols-5')
      expect(completed.closest('article')!.className).toContain('min-w-0')
      expect(screen.getByText('Queue').className).toContain('block')
      expect(screen.getByText('Job type').className).toContain('block')
    } finally {
      i18n.useT = origUseT
    }
  })

  it('contains wide failed-jobs and in-flight tables in horizontal scroll wrappers and truncates long failure reasons', async () => {
    const longReason = `queue.error_${'x'.repeat(180)}`
    mockApi(snapshot({
      failedJobs: [{ id: 'failed-long-1', queue: 'q1', type: 'sync', workerId: 'mod:worker', errorCode: longReason, attemptsMade: 2, failedAt: 1_700_000_000_000 }],
      inFlight: [{ id: 'active-1', queue: 'q1', type: 'sync', state: 'active', runningMs: 1_200 }],
    }))
    render(<QueueStatusPanel />)

    const reasonEl = await screen.findByTitle(longReason)
    expect(reasonEl.className).toContain('max-w-xs')
    expect(reasonEl.className).toContain('truncate')
    expect(reasonEl.closest('table')!.parentElement!.className).toContain('overflow-x-auto')
    expect(reasonEl.closest('table')!.parentElement!.className).toContain('min-w-0')

    const activeCell = await screen.findByText('active-1')
    expect(activeCell.closest('table')!.parentElement!.className).toContain('overflow-x-auto')
  })

  it('explains unavailable timing metrics for local queues instead of rendering an unexplained n/a grid', async () => {
    mockApi(snapshot({
      strategy: 'local',
      fidelity: 'partial',
      failedJobs: undefined,
      failedJobsUnavailable: true,
      inFlightUnavailable: true,
      processingStats: { sampleSize: 0, fidelity: 'partial' },
    }))
    render(<QueueStatusPanel />)

    expect(await screen.findByRole('note')).toBeTruthy()
    expect(screen.getByText(/Local queue strategy: completed-job timestamps and failed-job details are not retained/i)).toBeTruthy()
    expect(screen.getByText(/Processing timings are n\/a: this queue strategy does not retain completed-job timestamps/i)).toBeTruthy()
    expect(screen.queryByText('Based on 0 recently completed jobs')).toBeNull()
    expect(screen.queryAllByText('n/a')).toHaveLength(0)
  })

  it('explains n/a timing values for an async queue with no completed jobs yet', async () => {
    mockApi(snapshot({
      strategy: 'async',
      fidelity: 'exact',
      processingStats: { sampleSize: 0 },
    }))
    render(<QueueStatusPanel />)

    expect(await screen.findByText(/Timing values are n\/a because no completed jobs have been recorded yet/i)).toBeTruthy()
    expect(screen.queryByRole('note')).toBeNull()
    expect(screen.getAllByText('n/a')).toHaveLength(4)
  })

  it('shows a refresh indicator and disables the refresh button while a refresh is in flight', async () => {
    let releaseRefresh!: (value: QueueStatusSnapshot) => void
    let calls = 0
    readApiResultOrThrow.mockImplementation(() => {
      calls += 1
      if (calls === 1) return Promise.resolve(snapshot())
      return new Promise<QueueStatusSnapshot>((resolve) => { releaseRefresh = resolve })
    })

    render(<QueueStatusPanel />)
    const refreshButton = await screen.findByRole('button', { name: 'Refresh' })
    expect(screen.queryByRole('status')).toBeNull()

    fireEvent.click(refreshButton)

    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Refreshing…'))
    expect((screen.getByRole('button', { name: 'Refresh' }) as HTMLButtonElement).disabled).toBe(true)
    expect(refreshButton.closest('section')!.getAttribute('aria-busy')).toBe('true')

    releaseRefresh(snapshot())

    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
    expect((screen.getByRole('button', { name: 'Refresh' }) as HTMLButtonElement).disabled).toBe(false)
    expect(refreshButton.closest('section')!.getAttribute('aria-busy')).toBe('false')
  })

  it('renders agedWaiting and agedDelayed in separate sections and omits warning styling on delayed jobs', async () => {
    mockApi(snapshot({
      agedWaiting: [{ id: 'wait-1', queue: 'q1', type: 'sync', state: 'waiting', ageMs: 120_000 }],
      agedDelayed: [{ id: 'delay-1', queue: 'q1', type: 'reminder', state: 'delayed', ageMs: 120_000 }],
    }))
    render(<QueueStatusPanel />)

    expect(await screen.findByRole('heading', { name: 'Oldest queued' })).toBeTruthy()
    expect(await screen.findByRole('heading', { name: 'Scheduled / delayed' })).toBeTruthy()

    const waitingRow = await screen.findByRole('button', { name: /wait-1/ })
    const delayedRow = await screen.findByRole('button', { name: /delay-1/ })

    expect(waitingRow.textContent).toContain('wait-1')
    expect(delayedRow.textContent).toContain('delay-1')
    expect(waitingRow.querySelector('.text-status-warning-text')).not.toBeNull()
    expect(delayedRow.querySelector('.text-status-warning-text')).toBeNull()
  })
})

/**
 * @jest-environment jsdom
 */
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import enDict from '../../../i18n/en.json'
import { ActivityTimeline } from '../ActivityTimeline'
import type { InteractionSummary } from '../types'

const apiCallOrThrowMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'),
  apiCallOrThrow: (...args: unknown[]) => apiCallOrThrowMock(...args),
}))

const en = enDict as Record<string, string>

const SUMMARY_TEXT = 'The customer asked for a revised offer.\nThey expect a reply this week.'

const SUMMARY_PAYLOAD = {
  ok: true,
  summary: SUMMARY_TEXT,
  sentiment: 'negative',
  messageCount: 3,
  generatedAt: '2026-12-18T10:00:00.000Z',
  cached: true,
}

const REFUSAL_COPY = [
  { reason: 'unavailable', text: 'AI is not configured for this workspace.' },
  { reason: 'forbidden', text: "You don't have permission to generate summaries." },
  { reason: 'empty', text: 'This thread has no text to summarize.' },
  { reason: 'busy', text: 'A summary of this thread is being generated. Try again in a moment.' },
  { reason: 'failed', text: 'Could not generate the summary. Try again.' },
]

function createEmail(overrides: Partial<InteractionSummary> = {}): InteractionSummary {
  return {
    id: 'email-1',
    interactionType: 'email',
    title: 'Re: Revised offer',
    body: 'Hello, please send the revised offer.',
    status: 'done',
    scheduledAt: null,
    occurredAt: '2026-12-10T09:30:00.000Z',
    source: 'channel',
    entityId: 'person-1',
    externalMessageId: '22222222-2222-4222-8222-222222222222',
    _integrations: {},
    createdAt: '2026-12-10T09:30:00.000Z',
    updatedAt: '2026-12-10T09:30:00.000Z',
    ...overrides,
  }
}

function resolveApiWith(payload: unknown) {
  apiCallOrThrowMock.mockResolvedValue({ ok: true, status: 200, result: payload })
}

function httpError(status: number): Error {
  return Object.assign(new Error(`Request failed (${status})`), { status })
}

function renderTimeline(activities: InteractionSummary[], props: Partial<Parameters<typeof ActivityTimeline>[0]> = {}) {
  return renderWithProviders(<ActivityTimeline activities={activities} {...props} />, { dict: en })
}

beforeEach(() => {
  apiCallOrThrowMock.mockReset()
})

describe('ActivityTimeline email summary toggle', () => {
  it('renders the toggle for a channel email whose _integrations were emptied by the enricher', () => {
    renderTimeline([createEmail()])

    expect(screen.getByRole('button', { name: 'Summarize' })).not.toHaveAttribute('aria-pressed')
    expect(screen.getByText('Hello, please send the revised offer.')).toBeInTheDocument()
  })

  it.each([
    { label: 'null', externalMessageId: null },
    { label: 'undefined', externalMessageId: undefined },
    { label: 'empty', externalMessageId: '' },
  ])('does not render the toggle for a manual email ($label externalMessageId)', ({ externalMessageId }) => {
    renderTimeline([
      createEmail({ externalMessageId, source: 'manual', _integrations: { email: { messageId: 'legacy' } } }),
    ])

    expect(screen.queryByTestId('email-summary-toggle')).toBeNull()
    expect(screen.getByRole('button', { name: 'Reply' })).toBeInTheDocument()
  })

  it('does not render the toggle for other activity types that carry an external message id', () => {
    renderTimeline([createEmail({ interactionType: 'call', title: 'Intro call' })])

    expect(screen.queryByTestId('email-summary-toggle')).toBeNull()
  })

  it('replaces the Summarize, Show email and Sentiment chips and keeps Reply at the toggle size', () => {
    renderTimeline([createEmail()])

    expect(screen.getAllByRole('button', { name: 'Summarize' })).toHaveLength(1)
    expect(screen.queryByRole('button', { name: 'Show email' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Sentiment' })).toBeNull()

    const toggle = screen.getByRole('button', { name: 'Summarize' })
    const reply = screen.getByRole('button', { name: 'Reply' })
    expect(toggle).toHaveClass('h-8')
    expect(reply).toHaveClass('h-8')
    expect(reply).not.toHaveClass('h-auto')
  })

  it('swaps the preview for the summary view and back, asking the server again on reopen', async () => {
    resolveApiWith(SUMMARY_PAYLOAD)
    renderTimeline([createEmail()])

    fireEvent.click(screen.getByRole('button', { name: 'Summarize' }))

    const summaryText = await screen.findByTestId('email-thread-summary-text')
    expect(summaryText.textContent).toBe(SUMMARY_TEXT)
    expect(screen.getByText('AI summary · latest messages included: 3')).toBeInTheDocument()
    expect(screen.getByText('Negative')).toHaveClass('bg-status-error-bg')
    expect(screen.getByRole('button', { name: 'How sentiment is assessed' })).toBeInTheDocument()
    expect(screen.queryByText('Hello, please send the revised offer.')).toBeNull()
    expect(screen.getByText('Re: Revised offer')).toBeInTheDocument()

    expect(screen.getByRole('status')).toHaveTextContent('AI summary shown.')

    const showEmail = screen.getByRole('button', { name: 'Show email' })
    expect(showEmail).not.toHaveAttribute('aria-pressed')
    fireEvent.click(showEmail)

    expect(screen.queryByTestId('email-thread-summary')).toBeNull()
    expect(screen.getByText('Hello, please send the revised offer.')).toBeInTheDocument()
    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)

    resolveApiWith({ ...SUMMARY_PAYLOAD, summary: 'Updated after a new reply.', messageCount: 4 })
    fireEvent.click(screen.getByRole('button', { name: 'Summarize' }))
    expect((await screen.findByTestId('email-thread-summary-text')).textContent).toBe('Updated after a new reply.')
    expect(screen.getByText('AI summary · latest messages included: 4')).toBeInTheDocument()
    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(2)
    expect(apiCallOrThrowMock.mock.calls[0][0]).toBe('/api/customers/interactions/email-1/thread-summary')
    expect(apiCallOrThrowMock.mock.calls[1][0]).toBe('/api/customers/interactions/email-1/thread-summary')
  })

  it.each([
    { label: 'without a title', overrides: { title: null } },
    { label: 'without a body', overrides: { body: null } },
    { label: 'without a title and a body', overrides: { title: null, body: null } },
  ])('renders the summary in its own slot for an email $label', async ({ overrides }) => {
    resolveApiWith(SUMMARY_PAYLOAD)
    renderTimeline([createEmail(overrides)])

    fireEvent.click(screen.getByRole('button', { name: 'Summarize' }))

    expect((await screen.findByTestId('email-thread-summary-text')).textContent).toBe(SUMMARY_TEXT)
  })

  it('shows Summarizing… and marks the toggle busy while the request runs', async () => {
    let release: (value: unknown) => void = () => {}
    apiCallOrThrowMock.mockReturnValue(new Promise((resolve) => { release = resolve }))
    renderTimeline([createEmail()])

    fireEvent.click(screen.getByRole('button', { name: 'Summarize' }))

    const toggle = screen.getByTestId('email-summary-toggle')
    expect(toggle).toHaveAttribute('aria-disabled', 'true')
    expect(toggle).toHaveAttribute('aria-busy', 'true')
    expect(toggle).toHaveTextContent('Summarizing…')
    fireEvent.click(toggle)
    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)

    release({ ok: true, status: 200, result: SUMMARY_PAYLOAD })
    const showEmail = await screen.findByRole('button', { name: 'Show email' })
    expect(showEmail).not.toHaveAttribute('aria-disabled')
    expect(showEmail).not.toHaveAttribute('aria-busy')
  })

  it.each(REFUSAL_COPY)('renders the $reason refusal inline and keeps the email preview', async ({ reason, text }) => {
    resolveApiWith({ ok: false, reason })
    renderTimeline([createEmail()])

    fireEvent.click(screen.getByRole('button', { name: 'Summarize' }))

    const hint = await screen.findByTestId('email-summary-hint')
    expect(hint).toHaveTextContent(text)
    expect(screen.getByRole('status')).toHaveClass('text-muted-foreground')
    expect(screen.queryByTestId('email-thread-summary')).toBeNull()
    expect(screen.getByText('Hello, please send the revised offer.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Summarize' })).toBeEnabled()
  })

  it.each([404, 403, 422, 500])('renders the failed hint when the request throws %i', async (status) => {
    apiCallOrThrowMock.mockRejectedValue(httpError(status))
    renderTimeline([createEmail()])

    fireEvent.click(screen.getByRole('button', { name: 'Summarize' }))

    expect(await screen.findByTestId('email-summary-hint')).toHaveTextContent(
      'Could not generate the summary. Try again.',
    )
    expect(screen.queryByTestId('email-thread-summary')).toBeNull()
    expect(screen.getByRole('button', { name: 'Summarize' })).toBeEnabled()
  })

  it('renders the rateLimited hint when the request is throttled', async () => {
    apiCallOrThrowMock.mockRejectedValue(httpError(429))
    renderTimeline([createEmail()])

    fireEvent.click(screen.getByRole('button', { name: 'Summarize' }))

    expect(await screen.findByTestId('email-summary-hint')).toHaveTextContent(
      'Too many summaries requested. Wait a minute and try again.',
    )
    expect(screen.queryByTestId('email-thread-summary')).toBeNull()
  })

  it('keeps each email row on its own summary state', async () => {
    resolveApiWith(SUMMARY_PAYLOAD)
    renderTimeline([
      createEmail({ id: 'email-1', title: 'First thread' }),
      createEmail({ id: 'email-2', title: 'Second thread' }),
    ])

    const rows = screen.getAllByTestId('activity-timeline-item')
    fireEvent.click(within(rows[1]).getByRole('button', { name: 'Summarize' }))

    expect(await within(rows[1]).findByTestId('email-thread-summary')).toBeInTheDocument()
    expect(within(rows[0]).queryByTestId('email-thread-summary')).toBeNull()
    expect(within(rows[0]).getByRole('button', { name: 'Summarize' })).toBeInTheDocument()
    expect(apiCallOrThrowMock.mock.calls[0][0]).toBe('/api/customers/interactions/email-2/thread-summary')
  })

  it('sends the request through the runMutation prop', async () => {
    resolveApiWith(SUMMARY_PAYLOAD)
    const runMutation = jest.fn(<T,>(operation: () => Promise<T>) => operation())
    renderTimeline([createEmail()], { runMutation })

    fireEvent.click(screen.getByRole('button', { name: 'Summarize' }))
    await screen.findByTestId('email-thread-summary')

    expect(runMutation).toHaveBeenCalledTimes(1)
    expect(runMutation.mock.calls[0][1]).toEqual({ id: 'email-1', operation: 'summarizeEmailThread' })
  })
})

describe('ActivityTimeline email summary row isolation', () => {
  it('still opens the row for editing on click and Enter outside the summary controls', () => {
    const onEdit = jest.fn()
    renderTimeline([createEmail()], { onEdit })

    fireEvent.click(screen.getByText('Re: Revised offer'))
    fireEvent.keyDown(screen.getByText('Re: Revised offer'), { key: 'Enter' })

    expect(onEdit).toHaveBeenCalledTimes(2)
  })

  it('does not open the row when the toggle is clicked or activated with the keyboard', async () => {
    resolveApiWith(SUMMARY_PAYLOAD)
    const onEdit = jest.fn()
    renderTimeline([createEmail()], { onEdit })

    const toggle = screen.getByRole('button', { name: 'Summarize' })
    fireEvent.keyDown(toggle, { key: 'Enter' })
    fireEvent.keyDown(toggle, { key: ' ' })
    fireEvent.click(toggle)

    const showEmail = await screen.findByRole('button', { name: 'Show email' })
    fireEvent.keyDown(showEmail, { key: 'Enter' })
    fireEvent.click(showEmail)

    expect(onEdit).not.toHaveBeenCalled()
  })

  it('does not open the row when the summary text or the sentiment info button is used', async () => {
    resolveApiWith(SUMMARY_PAYLOAD)
    const onEdit = jest.fn()
    renderTimeline([createEmail()], { onEdit })

    fireEvent.click(screen.getByRole('button', { name: 'Summarize' }))
    const summaryText = await screen.findByTestId('email-thread-summary-text')

    fireEvent.click(summaryText)
    fireEvent.keyDown(summaryText, { key: 'Enter' })
    fireEvent.click(screen.getByText('AI summary · latest messages included: 3'))

    const infoButton = screen.getByRole('button', { name: 'How sentiment is assessed' })
    fireEvent.click(infoButton)
    fireEvent.keyDown(infoButton, { key: 'Enter' })

    expect(onEdit).not.toHaveBeenCalled()
  })

  it('shows the sentiment tooltip text from the row', async () => {
    resolveApiWith(SUMMARY_PAYLOAD)
    renderTimeline([createEmail()], { onEdit: jest.fn() })

    fireEvent.click(screen.getByRole('button', { name: 'Summarize' }))
    fireEvent.focus(await screen.findByRole('button', { name: 'How sentiment is assessed' }))

    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toHaveTextContent(en['customers.emailSummary.sentiment.tooltip'])
    })
  })
})

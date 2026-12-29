/**
 * @jest-environment jsdom
 */
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import enDict from '../../../i18n/en.json'
import { EmailThreadSummaryView } from '../EmailThreadSummaryView'
import type { EmailThreadSummary } from '../useEmailThreadSummary'

const en = enDict as Record<string, string>

const TOOLTIP_TEXT =
  "Sentiment is assessed by AI from the external participants' messages, with the latest messages counting most. Positive: interest or agreement. Neutral: informational or mixed. Negative: complaints, rejection or frustration. Generated once together with the summary."

function createSummary(overrides: Partial<EmailThreadSummary> = {}): EmailThreadSummary {
  return {
    summary: 'The customer asked for a revised offer.\nThey expect a reply this week.',
    sentiment: 'positive',
    messageCount: 4,
    generatedAt: '2026-12-18T10:00:00.000Z',
    cached: true,
    ...overrides,
  }
}

describe('EmailThreadSummaryView', () => {
  it('renders the summary as plain pre-line text with the message count footer', () => {
    renderWithProviders(<EmailThreadSummaryView summary={createSummary()} />, { dict: en })

    const text = screen.getByTestId('email-thread-summary-text')
    expect(text.textContent).toBe('The customer asked for a revised offer.\nThey expect a reply this week.')
    expect(text).toHaveClass('whitespace-pre-line')
    expect(screen.getByText('AI summary · latest messages included: 4')).toBeInTheDocument()
  })

  it('never interprets markup or markdown in the summary', () => {
    const summary = '<img src="x" onerror="alert(1)"> **bold** [link](https://example.com)'
    renderWithProviders(<EmailThreadSummaryView summary={createSummary({ summary })} />, { dict: en })

    const text = screen.getByTestId('email-thread-summary-text')
    expect(text.textContent).toBe(summary)
    expect(text.querySelector('img')).toBeNull()
    expect(text.querySelector('a')).toBeNull()
    expect(text.querySelector('strong')).toBeNull()
  })

  it.each([
    { sentiment: 'positive', label: 'Positive', className: 'bg-status-success-bg' },
    { sentiment: 'neutral', label: 'Neutral', className: 'bg-status-neutral-bg' },
    { sentiment: 'negative', label: 'Negative', className: 'bg-status-error-bg' },
  ] as const)('shows the $sentiment sentiment badge', ({ sentiment, label, className }) => {
    renderWithProviders(<EmailThreadSummaryView summary={createSummary({ sentiment })} />, { dict: en })

    expect(screen.getByText(label)).toHaveClass(className)
    expect(screen.getByText('Sentiment')).toBeInTheDocument()
  })

  it('explains the sentiment in a tooltip on the labelled info button', async () => {
    renderWithProviders(<EmailThreadSummaryView summary={createSummary()} />, { dict: en })

    const infoButton = screen.getByRole('button', { name: 'How sentiment is assessed' })
    expect(infoButton).toHaveAttribute('data-slot', 'icon-button')
    expect(infoButton).toHaveAttribute('type', 'button')
    expect(en['customers.emailSummary.sentiment.tooltip']).toBe(TOOLTIP_TEXT)

    fireEvent.focus(infoButton)

    expect(await screen.findByRole('tooltip')).toHaveTextContent(TOOLTIP_TEXT)
  })
})

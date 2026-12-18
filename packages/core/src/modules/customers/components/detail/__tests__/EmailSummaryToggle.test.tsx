/**
 * @jest-environment jsdom
 */
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import enDict from '../../../i18n/en.json'
import plDict from '../../../i18n/pl.json'
import deDict from '../../../i18n/de.json'
import esDict from '../../../i18n/es.json'
import koDict from '../../../i18n/ko.json'
import { EmailSummaryToggle } from '../EmailSummaryToggle'
import type { EmailThreadSummaryRefusal } from '../useEmailThreadSummary'

const en = enDict as Record<string, string>

const REFUSAL_COPY: Array<{ reason: EmailThreadSummaryRefusal; text: string }> = [
  { reason: 'unavailable', text: 'AI is not configured for this workspace.' },
  { reason: 'forbidden', text: "You don't have permission to generate summaries." },
  { reason: 'empty', text: 'This thread has no text to summarize.' },
  { reason: 'failed', text: 'Could not generate the summary. Try again.' },
]

const EMAIL_SUMMARY_KEYS = Object.keys(en).filter((key) => key.startsWith('customers.emailSummary.'))

describe('EmailSummaryToggle', () => {
  it('offers Summarize while the email is shown', () => {
    const onToggle = jest.fn()
    renderWithProviders(
      <EmailSummaryToggle showSummary={false} loading={false} refusal={null} onToggle={onToggle} />,
      { dict: en },
    )

    const toggle = screen.getByRole('button', { name: 'Summarize' })
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    expect(toggle).toHaveAttribute('type', 'button')
    expect(toggle).toHaveAttribute('data-slot', 'button')
    expect(toggle).toBeEnabled()
    expect(screen.queryByTestId('email-summary-hint')).toBeNull()

    fireEvent.click(toggle)
    expect(onToggle).toHaveBeenCalledTimes(1)
  })

  it('offers Show email while the summary is shown', () => {
    renderWithProviders(
      <EmailSummaryToggle showSummary loading={false} refusal={null} onToggle={jest.fn()} />,
      { dict: en },
    )

    expect(screen.getByRole('button', { name: 'Show email' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByRole('button', { name: 'Summarize' })).toBeNull()
  })

  it('is disabled and labelled Summarizing… while loading', () => {
    const onToggle = jest.fn()
    renderWithProviders(
      <EmailSummaryToggle showSummary={false} loading refusal={null} onToggle={onToggle} />,
      { dict: en },
    )

    const toggle = screen.getByTestId('email-summary-toggle')
    expect(toggle).toBeDisabled()
    expect(toggle).toHaveTextContent('Summarizing…')
    fireEvent.click(toggle)
    expect(onToggle).not.toHaveBeenCalled()
  })

  it.each(REFUSAL_COPY)('renders the $reason hint as muted text and keeps the button enabled', ({ reason, text }) => {
    renderWithProviders(
      <EmailSummaryToggle showSummary={false} loading={false} refusal={reason} onToggle={jest.fn()} />,
      { dict: en },
    )

    const hint = screen.getByTestId('email-summary-hint')
    expect(hint).toHaveTextContent(text)
    expect(hint).toHaveClass('text-muted-foreground')
    expect(screen.getByRole('button', { name: 'Summarize' })).toBeEnabled()
  })

  it.each([
    { locale: 'pl', dict: plDict as Record<string, string> },
    { locale: 'de', dict: deDict as Record<string, string> },
    { locale: 'es', dict: esDict as Record<string, string> },
    { locale: 'ko', dict: koDict as Record<string, string> },
  ])('ships every email summary key in $locale', ({ locale, dict }) => {
    expect(EMAIL_SUMMARY_KEYS.length).toBeGreaterThan(0)
    for (const key of EMAIL_SUMMARY_KEYS) {
      expect(typeof dict[key]).toBe('string')
      expect(dict[key].trim().length).toBeGreaterThan(0)
    }

    renderWithProviders(
      <EmailSummaryToggle showSummary={false} loading={false} refusal="failed" onToggle={jest.fn()} />,
      { locale, dict },
    )
    expect(screen.getByRole('button', { name: dict['customers.emailSummary.toggle.summarize'] })).toBeInTheDocument()
    expect(screen.getByTestId('email-summary-hint')).toHaveTextContent(dict['customers.emailSummary.errors.failed'])
  })
})

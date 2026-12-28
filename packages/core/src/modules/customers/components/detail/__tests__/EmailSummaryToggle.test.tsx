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
  { reason: 'busy', text: 'A summary of this thread is being generated. Try again in a moment.' },
  { reason: 'rateLimited', text: 'Too many summaries requested. Wait a minute and try again.' },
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
    expect(toggle).not.toHaveAttribute('aria-pressed')
    expect(toggle).not.toHaveAttribute('aria-disabled')
    expect(toggle).not.toHaveAttribute('aria-busy')
    expect(toggle).toHaveAttribute('type', 'button')
    expect(toggle).toHaveAttribute('data-slot', 'button')
    expect(toggle).toBeEnabled()
    expect(screen.queryByTestId('email-summary-hint')).toBeNull()
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('')
    expect(status).toHaveClass('sr-only')

    fireEvent.click(toggle)
    expect(onToggle).toHaveBeenCalledTimes(1)
  })

  it('offers Show email while the summary is shown', () => {
    renderWithProviders(
      <EmailSummaryToggle showSummary loading={false} refusal={null} onToggle={jest.fn()} />,
      { dict: en },
    )

    expect(screen.getByRole('button', { name: 'Show email' })).not.toHaveAttribute('aria-pressed')
    expect(screen.queryByRole('button', { name: 'Summarize' })).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent('AI summary shown.')
    expect(screen.queryByTestId('email-summary-hint')).toBeNull()
  })

  it('keeps focus and marks itself busy instead of disabled while loading', () => {
    const onToggle = jest.fn()
    renderWithProviders(
      <EmailSummaryToggle showSummary={false} loading refusal={null} onToggle={onToggle} />,
      { dict: en },
    )

    const toggle = screen.getByTestId('email-summary-toggle')
    toggle.focus()
    expect(toggle).toHaveFocus()
    expect(toggle).not.toBeDisabled()
    expect(toggle).toHaveAttribute('aria-disabled', 'true')
    expect(toggle).toHaveAttribute('aria-busy', 'true')
    expect(toggle).toHaveClass('bg-bg-disabled', 'text-text-disabled', 'border-border-disabled')
    expect(toggle).toHaveTextContent('Summarizing…')
    fireEvent.click(toggle)
    expect(onToggle).not.toHaveBeenCalled()
    expect(screen.getByTestId('email-summary-status')).toHaveTextContent('')
  })

  it('keeps one live region mounted while its text changes', () => {
    const { rerender } = renderWithProviders(
      <EmailSummaryToggle showSummary={false} loading={false} refusal={null} onToggle={jest.fn()} />,
      { dict: en },
    )
    const status = screen.getByRole('status')
    expect(status).toHaveAttribute('aria-live', 'polite')

    rerender(<EmailSummaryToggle showSummary={false} loading={false} refusal="busy" onToggle={jest.fn()} />)
    expect(screen.getByRole('status')).toBe(status)
    expect(status).toHaveTextContent('A summary of this thread is being generated. Try again in a moment.')

    rerender(<EmailSummaryToggle showSummary loading={false} refusal={null} onToggle={jest.fn()} />)
    expect(screen.getByRole('status')).toBe(status)
    expect(status).toHaveTextContent('AI summary shown.')
  })

  it.each(REFUSAL_COPY)('renders the $reason hint as muted text and keeps the button enabled', ({ reason, text }) => {
    renderWithProviders(
      <EmailSummaryToggle showSummary={false} loading={false} refusal={reason} onToggle={jest.fn()} />,
      { dict: en },
    )

    const hint = screen.getByTestId('email-summary-hint')
    expect(hint).toHaveTextContent(text)
    const status = screen.getByRole('status')
    expect(status).toContainElement(hint)
    expect(status).toHaveClass('text-muted-foreground')
    expect(status).not.toHaveClass('sr-only')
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

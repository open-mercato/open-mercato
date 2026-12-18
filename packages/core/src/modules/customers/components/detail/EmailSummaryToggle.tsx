'use client'

import * as React from 'react'
import { FileText, Mail } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { Button } from '@open-mercato/ui/primitives/button'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import type { EmailThreadSummaryRefusal } from './useEmailThreadSummary'

const REFUSAL_HINTS: Record<EmailThreadSummaryRefusal, { i18nKey: string; fallback: string }> = {
  unavailable: {
    i18nKey: 'customers.emailSummary.errors.unavailable',
    fallback: 'AI is not configured for this workspace.',
  },
  forbidden: {
    i18nKey: 'customers.emailSummary.errors.forbidden',
    fallback: "You don't have permission to generate summaries.",
  },
  empty: {
    i18nKey: 'customers.emailSummary.errors.empty',
    fallback: 'This thread has no text to summarize.',
  },
  busy: {
    i18nKey: 'customers.emailSummary.errors.busy',
    fallback: 'A summary of this thread is being generated. Try again in a moment.',
  },
  rateLimited: {
    i18nKey: 'customers.emailSummary.errors.rateLimited',
    fallback: 'Too many summaries requested. Wait a minute and try again.',
  },
  failed: {
    i18nKey: 'customers.emailSummary.errors.failed',
    fallback: 'Could not generate the summary. Try again.',
  },
}

const LOADING_BUTTON_CLASS =
  'cursor-progress border-border-disabled bg-bg-disabled text-text-disabled shadow-none hover:bg-bg-disabled hover:text-text-disabled'

export type EmailSummaryToggleProps = {
  showSummary: boolean
  loading: boolean
  refusal: EmailThreadSummaryRefusal | null
  onToggle: () => void
}

export function EmailSummaryToggle({ showSummary, loading, refusal, onToggle }: EmailSummaryToggleProps) {
  const t = useT()
  const hint = refusal ? REFUSAL_HINTS[refusal] : null
  const summaryAnnouncement = showSummary && !loading
    ? t('customers.emailSummary.status.shown', 'AI summary shown.')
    : null

  const handleClick = React.useCallback(() => {
    if (loading) return
    onToggle()
  }, [loading, onToggle])

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-disabled={loading || undefined}
        aria-busy={loading || undefined}
        className={cn(loading && LOADING_BUTTON_CLASS)}
        onClick={handleClick}
        data-testid="email-summary-toggle"
      >
        {loading ? (
          <>
            <Spinner size="sm" />
            {t('customers.emailSummary.toggle.loading', 'Summarizing…')}
          </>
        ) : showSummary ? (
          <>
            <Mail />
            {t('customers.emailSummary.toggle.showEmail', 'Show email')}
          </>
        ) : (
          <>
            <FileText />
            {t('customers.emailSummary.toggle.summarize', 'Summarize')}
          </>
        )}
      </Button>
      <p
        role="status"
        aria-live="polite"
        data-testid="email-summary-status"
        className={hint ? 'order-last basis-full text-xs text-muted-foreground' : 'sr-only'}
      >
        {hint ? <span data-testid="email-summary-hint">{t(hint.i18nKey, hint.fallback)}</span> : null}
        {summaryAnnouncement}
      </p>
    </>
  )
}

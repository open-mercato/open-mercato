'use client'

import * as React from 'react'
import { FileText, Mail } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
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
  failed: {
    i18nKey: 'customers.emailSummary.errors.failed',
    fallback: 'Could not generate the summary. Try again.',
  },
}

export type EmailSummaryToggleProps = {
  showSummary: boolean
  loading: boolean
  refusal: EmailThreadSummaryRefusal | null
  onToggle: () => void
}

export function EmailSummaryToggle({ showSummary, loading, refusal, onToggle }: EmailSummaryToggleProps) {
  const t = useT()
  const hint = refusal ? REFUSAL_HINTS[refusal] : null

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-pressed={showSummary}
        disabled={loading}
        onClick={onToggle}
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
      {hint ? (
        <p
          role="status"
          data-testid="email-summary-hint"
          className="order-last basis-full text-xs text-muted-foreground"
        >
          {t(hint.i18nKey, hint.fallback)}
        </p>
      ) : null}
    </>
  )
}

'use client'

import * as React from 'react'
import { Info } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import type { StatusMap } from '@open-mercato/ui/primitives/status-badge'
import { SimpleTooltip } from '@open-mercato/ui/primitives/tooltip'
import type { EmailThreadSentiment, EmailThreadSummary } from './useEmailThreadSummary'

const SENTIMENT_VARIANTS: StatusMap<EmailThreadSentiment> = {
  positive: 'success',
  neutral: 'neutral',
  negative: 'error',
}

const SENTIMENT_LABELS: Record<EmailThreadSentiment, { i18nKey: string; fallback: string }> = {
  positive: { i18nKey: 'customers.emailSummary.sentiment.positive', fallback: 'Positive' },
  neutral: { i18nKey: 'customers.emailSummary.sentiment.neutral', fallback: 'Neutral' },
  negative: { i18nKey: 'customers.emailSummary.sentiment.negative', fallback: 'Negative' },
}

export type EmailThreadSummaryViewProps = {
  summary: EmailThreadSummary
}

export function EmailThreadSummaryView({ summary }: EmailThreadSummaryViewProps) {
  const t = useT()
  const sentimentLabel = SENTIMENT_LABELS[summary.sentiment]

  return (
    <div data-testid="email-thread-summary" className="space-y-1.5">
      <p
        data-testid="email-thread-summary-text"
        className="break-words whitespace-pre-line text-xs leading-snug text-foreground"
      >
        {summary.summary}
      </p>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-xs text-muted-foreground">
          {t('customers.emailSummary.footer', 'AI summary · latest messages included: {count}', {
            count: summary.messageCount,
          })}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="text-xs text-muted-foreground">
            {t('customers.emailSummary.sentiment.label', 'Sentiment')}
          </span>
          <StatusBadge variant={SENTIMENT_VARIANTS[summary.sentiment]}>
            {t(sentimentLabel.i18nKey, sentimentLabel.fallback)}
          </StatusBadge>
          <SimpleTooltip
            content={t(
              'customers.emailSummary.sentiment.tooltip',
              "Sentiment is assessed by AI from the external participants' messages, with the latest messages counting most. Positive: interest or agreement. Neutral: informational or mixed. Negative: complaints, rejection or frustration. Generated once together with the summary.",
            )}
            size="lg"
          >
            <IconButton
              type="button"
              variant="ghost"
              size="xs"
              aria-label={t('customers.emailSummary.sentiment.infoAria', 'How sentiment is assessed')}
            >
              <Info className="size-3" />
            </IconButton>
          </SimpleTooltip>
        </span>
      </div>
    </div>
  )
}

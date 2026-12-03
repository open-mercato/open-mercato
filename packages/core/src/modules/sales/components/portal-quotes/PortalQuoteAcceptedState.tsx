"use client"

import * as React from 'react'
import Link from 'next/link'
import { ArrowLeft, CircleCheck } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { useT } from '@open-mercato/shared/lib/i18n/context'

export type PortalQuoteAcceptedStateProps = {
  orgSlug: string
  orderNumber: string
}

export function PortalQuoteAcceptedState({ orgSlug, orderNumber }: PortalQuoteAcceptedStateProps) {
  const t = useT()
  return (
    <div data-portal-quote-accepted="" role="status">
      <EmptyState
        variant="subtle"
        size="lg"
        icon={<CircleCheck className="size-6 text-status-success-icon" aria-hidden />}
        title={t('sales.portal.quotes.accepted.title', 'Quote accepted')}
        description={t('sales.portal.quotes.accepted.message', 'Quote accepted. Your order number is {{orderNumber}}.', { orderNumber })}
        actions={(
          <Button asChild variant="outline">
            <Link href={`/${orgSlug}/portal/quotes`}>
              <ArrowLeft className="size-4" aria-hidden />
              {t('sales.portal.quotes.backToList', 'Back to quotes')}
            </Link>
          </Button>
        )}
      />
    </div>
  )
}

export default PortalQuoteAcceptedState

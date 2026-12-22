"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { BillingDocumentsTable } from './BillingDocumentsTable'

export type OrderBillingDocumentsSectionProps = {
  orderId: string
  canViewCreditMemos: boolean
}

export function OrderBillingDocumentsSection({ orderId, canViewCreditMemos }: OrderBillingDocumentsSectionProps) {
  const t = useT()
  return (
    <div className="flex flex-col gap-6" data-testid="sales-order-billing-documents">
      <BillingDocumentsTable
        kind="invoice"
        orderId={orderId}
        title={<h3 className="text-base font-semibold">{t('sales.billing.invoices.title', 'Invoices')}</h3>}
      />
      {canViewCreditMemos ? (
        <BillingDocumentsTable
          kind="credit_memo"
          orderId={orderId}
          title={<h3 className="text-base font-semibold">{t('sales.billing.creditMemos.title', 'Credit memos')}</h3>}
        />
      ) : null}
    </div>
  )
}

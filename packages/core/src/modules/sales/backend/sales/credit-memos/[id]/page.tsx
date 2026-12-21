"use client"

import { BillingDocumentDetailPage } from '../../../../components/billing/BillingDocumentDetail'

export default function SalesCreditMemoDetailPage({ params }: { params?: { id?: string } }) {
  return <BillingDocumentDetailPage kind="credit_memo" id={params?.id} />
}

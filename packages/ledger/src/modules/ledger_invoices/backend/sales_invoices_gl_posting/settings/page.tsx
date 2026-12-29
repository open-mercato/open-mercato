import { redirect } from 'next/navigation'

/**
 * @deprecated Use `/backend/ledger_invoices/settings`. earliest-removal=0.13.0
 */
export default function LegacySalesInvoicePostingSettingsPage() {
  redirect('/backend/ledger_invoices/settings')
}

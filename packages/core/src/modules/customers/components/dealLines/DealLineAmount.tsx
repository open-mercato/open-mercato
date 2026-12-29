import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatCurrency } from '@open-mercato/ui/utils/format'

export function DealLineAmount({ amount, currencyCode }: { amount: string; currencyCode?: string | null }) {
  const t = useT()
  const locale = useLocale()
  const shown = formatCurrency(amount, currencyCode, locale)
  const exact = formatCurrency(amount, currencyCode, locale, null, { showAllDigits: true })
  if (shown === exact) return <span className="tabular-nums">{shown}</span>
  return (
    <details className="tabular-nums" onClick={(event) => event.stopPropagation()}>
      <summary className="cursor-pointer rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        {shown}
      </summary>
      <span className="text-xs text-muted-foreground">{t('customers.deals.lineItems.exactAmount', { amount: exact ?? amount })}</span>
    </details>
  )
}

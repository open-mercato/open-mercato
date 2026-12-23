import * as React from 'react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import type { DataTableProps } from '@open-mercato/ui/backend/DataTable'
import { DealLineAmount } from './DealLineAmount'
import type { DealLine } from './dealLineRows'

const wideViewport = '(min-width: 768px)'

function subscribe(onChange: () => void) {
  const query = window.matchMedia?.(wideViewport)
  query?.addEventListener('change', onChange)
  return () => query?.removeEventListener('change', onChange)
}

function useStackedRows() {
  return React.useSyncExternalStore(subscribe, () => window.matchMedia?.(wideViewport).matches === false, () => false)
}

export function useDealLineColumns(): DataTableProps<DealLine>['columns'] {
  const t = useT()
  const locale = useLocale()
  const stacked = useStackedRows()

  return React.useMemo(() => {
    const missing = <span className="text-muted-foreground">{t('customers.deals.lineItems.notAvailable')}</span>
    const quantityFormat = new Intl.NumberFormat(locale, { maximumFractionDigits: 4 })
    const percentFormat = new Intl.NumberFormat(locale, { style: 'unit', unit: 'percent', maximumFractionDigits: 4 })

    function discount({ discountType, discountPercent, discountAmount }: DealLine) {
      if (discountType === 'percent' && discountPercent) return percentFormat.format(discountPercent as Intl.StringNumericLiteral)
      if (discountType === 'fixed' && discountAmount) return <DealLineAmount {...discountAmount} />
      return discountType === 'none' ? t('customers.deals.lineItems.discountTypes.none') : missing
    }

    const details = [
      {
        id: 'quantity',
        header: t('customers.deals.lineItems.fields.quantity'),
        render: (line: DealLine) => line.quantity ? quantityFormat.format(line.quantity as Intl.StringNumericLiteral) : missing,
      },
      {
        id: 'unitPrice',
        header: t('customers.deals.lineItems.fields.unitPrice'),
        render: (line: DealLine) => line.unitPrice ? <DealLineAmount {...line.unitPrice} /> : missing,
      },
      { id: 'discount', header: t('customers.deals.lineItems.fields.discount'), render: discount },
      {
        id: 'lineTotal',
        header: t('customers.deals.lineItems.fields.lineTotal'),
        render: (line: DealLine) => line.lineTotal ? <DealLineAmount {...line.lineTotal} /> : missing,
      },
    ]

    return [
      {
        accessorKey: 'name',
        header: t('customers.deals.lineItems.fields.name'),
        meta: { truncate: false },
        cell: ({ row: { original } }) => (
          <div data-deal-line-id={original.id} className="min-w-0 whitespace-normal break-words">
            <span className="font-medium">{original.name ?? missing}</span>
            {original.sku && <p className="text-xs text-muted-foreground">{original.sku}</p>}
            {stacked && (
              <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2">
                {details.map(({ id, header, render }) => (
                  <div key={id} className="min-w-0">
                    <dt className="text-xs text-muted-foreground">{header}</dt>
                    <dd className="break-words">{render(original)}</dd>
                  </div>
                ))}
              </dl>
            )}
          </div>
        ),
      },
      ...(stacked ? [] : details.map(({ id, header, render }) => ({
        id,
        header,
        meta: { truncate: false },
        cell: ({ row }: { row: { original: DealLine } }) => render(row.original),
      }))),
    ]
  }, [locale, stacked, t])
}

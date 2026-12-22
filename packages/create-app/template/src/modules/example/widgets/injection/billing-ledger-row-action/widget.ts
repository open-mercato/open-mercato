import { InjectionPosition } from '@open-mercato/shared/modules/widgets/injection-position'
import type { InjectionRowActionWidget } from '@open-mercato/shared/modules/widgets/injection'

function documentHref(row: Record<string, unknown>): string | null {
  const id = row.id
  if (typeof id !== 'string' || id.length === 0) return null
  return row.kind === 'credit_memo'
    ? `/backend/sales/credit-memos/${encodeURIComponent(id)}`
    : `/backend/sales/invoices/${encodeURIComponent(id)}`
}

const widget: InjectionRowActionWidget = {
  metadata: {
    id: 'example.injection.billing-ledger-row-action',
    requiredModules: ['sales'],
    priority: 30,
  },
  rowActions: [
    {
      id: 'example.billing.ledger',
      label: 'example.billingLedger.action.open',
      placement: { position: InjectionPosition.Last },
      onSelect: (row, context) => {
        if (!row || typeof row !== 'object') return
        const href = documentHref(row as Record<string, unknown>)
        const navigate = (context as { navigate?: (href: string) => void }).navigate
        if (!href || typeof navigate !== 'function') return
        navigate(href)
      },
    },
  ],
}

export default widget

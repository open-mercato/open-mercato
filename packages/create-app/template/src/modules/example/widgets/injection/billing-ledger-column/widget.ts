import type { InjectionColumnWidget } from '@open-mercato/shared/modules/widgets/injection'

const DAY_MS = 24 * 60 * 60 * 1000

function daysSince(value: unknown): number | null {
  if (typeof value !== 'string' || value.length === 0) return null
  const issued = Date.parse(value)
  if (Number.isNaN(issued)) return null
  return Math.max(0, Math.floor((Date.now() - issued) / DAY_MS))
}

const widget: InjectionColumnWidget = {
  metadata: {
    id: 'example.injection.billing-ledger-column',
    requiredModules: ['sales'],
    priority: 40,
  },
  columns: [
    {
      id: 'example_days_since_issue',
      header: 'example.billingLedger.column.daysSinceIssue',
      accessorKey: 'issueDate',
      sortable: false,
      cell: ({ getValue }) => {
        const days = daysSince(getValue())
        return days === null ? '—' : String(days)
      },
    },
  ],
}

export default widget

import snapshot from '../migrations/.snapshot-open-mercato.json'
import privacy from '../privacy'

const commonColumns = ['id', 'tenant_id', 'organization_id', 'created_at', 'updated_at']
const scheduleColumns = ['frequency', 'starts_on', 'anchor_day', 'period_count']

const referenceOnlySchemas = {
  sales_quote_recurrences: [...commonColumns, ...scheduleColumns, 'quote_id'],
  sales_order_recurrences: [
    ...commonColumns, ...scheduleColumns, 'order_id', 'ends_on', 'next_period_index', 'next_invoice_on',
    'status', 'schedule_version', 'cancel_requested_at', 'cancel_effective_on', 'cancel_settlement',
    'cancelled_by_user_id', 'cancel_idempotency_key', 'cancel_result', 'deleted_at',
  ],
  sales_recurring_periods: [
    ...commonColumns, 'order_id', 'period_index', 'period_start', 'period_end', 'invoice_id',
    'billed_factor', 'credit_memo_id', 'credited_factor', 'events_emitted_at',
  ],
}

describe('recurring Sales privacy classification', () => {
  it.each(Object.entries(referenceOnlySchemas))('requires a new privacy assessment when %s gains fields', (tableName, approvedColumns) => {
    const table = snapshot.tables.find((candidate) => candidate.name === tableName)
    expect(table).toBeDefined()
    if (!table) throw new Error('[internal] Recurrence table is missing from the migration snapshot')

    expect(privacy.exemptTables?.[tableName]).toBeDefined()
    expect(Object.keys(table.columns).sort()).toEqual([...approvedColumns].sort())
    expect(table.columns.tenant_id).toMatchObject({ type: 'uuid', nullable: false })
    expect(table.columns.organization_id).toMatchObject({ type: 'uuid', nullable: false })
  })
})

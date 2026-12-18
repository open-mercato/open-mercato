import { buildConflictChangeRows } from '../lib/conflictPresentation'
import type { RecordLockUiConflict } from '../lib/clientLockStore'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import customersPl from '@open-mercato/core/modules/customers/i18n/pl.json'
import salesPl from '@open-mercato/core/modules/sales/i18n/pl.json'

const dictionary: Record<string, string> = { ...customersPl, ...salesPl }
const translate: TranslateFn = (key, fallback) => dictionary[key] ?? (typeof fallback === 'string' ? fallback : key)

function conflict(resourceKind: string, fields: string[]): RecordLockUiConflict {
  return {
    id: 'conflict-1', resourceKind, resourceId: 'record-1',
    baseActionLogId: null, incomingActionLogId: null,
    allowIncomingOverride: false, canOverrideIncoming: false, resolutionOptions: [],
    changes: fields.map(field => ({ field, displayValue: 'base', incomingValue: 'incoming', mineValue: 'mine' })),
  }
}

describe('conflict field labels in Polish', () => {
  test.each(['title', 'snapshot.title', 'entity.title', 'deal.title', 'snapshot.deal.title'])('uses the deal form title label for %s', field => {
    expect(buildConflictChangeRows(conflict('customers.deal', [field]), translate)).toEqual([
      { field, label: 'Tytuł', base: 'base', from: 'incoming', to: 'mine' },
    ])
  })

  test('uses CRM metadata for other deal fields and nested person profiles', () => {
    expect(buildConflictChangeRows(conflict('customers.deal', ['value_currency']), translate)[0].label).toBe('Waluta')
    expect(buildConflictChangeRows(conflict('customers.person', ['snapshot.profile.firstName', 'profile.jobTitle']), translate)
      .map(row => row.label)).toEqual([customersPl['customers.people.createDialog.firstName'], customersPl['customers.people.detail.fields.jobTitle']])
    expect(buildConflictChangeRows(conflict('customers.company', ['entity.legalName']), translate)[0].label)
      .toBe(customersPl['customers.companies.detail.fields.legalName'])
  })

  test('preserves humanized labels for unknown, custom and unregistered resources', () => {
    expect(buildConflictChangeRows(conflict('customers.deal', ['externalReference', 'cf_title', 'custom.title', 'snapshot.custom.title']), translate)
      .map(row => row.label)).toEqual(['External Reference', 'Title', 'Title', 'Snapshot / Custom / Title'])
    expect(buildConflictChangeRows(conflict('example.record', ['title']), translate)[0].label).toBe('Title')
    expect(buildConflictChangeRows(conflict('customers.deal', ['title']), (_key, fallback) => typeof fallback === 'string' ? fallback : '')[0].label).toBe('Title')
  })

  test.each(['sales.order', 'sales.quote'])('preserves %s labels and collection summaries', resourceKind => {
    const record = conflict(resourceKind, ['customerReference', 'lines', 'unmappedField'])
    record.changes[1].mineValue = [{ name: 'Product A', quantity: '2', unitPriceGross: '12', currencyCode: 'PLN' }]
    const rows = buildConflictChangeRows(record, translate)
    expect(rows[0].label).toBe(salesPl['sales.documents.history.fields.customerReference'])
    expect(rows[1].label).toBe(salesPl['sales.documents.items.title'])
    expect(rows[1].to).toBe(`Product A (${salesPl['sales.documents.history.fields.quantity']}: 2, 12 PLN)`)
    expect(rows[2].label).toBe('Unmapped Field')
  })
})

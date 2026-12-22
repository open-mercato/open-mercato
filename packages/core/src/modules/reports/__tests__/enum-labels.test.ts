/**
 * QA 2026-12-08 (TC-REPORTS-037): deal statuses come from a tenant dictionary, so results showed
 * raw values ("in_progress"). Enum fields may declare a `labelSource`; labels are looked up in one
 * batch per field and formatting prefers them.
 */
import type { Dataset } from '@open-mercato/shared/modules/reports/dsl'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { enumLabelKey, resolveEnumLabels } from '../lib/fk-labels'
import { formatReportValue } from '../lib/format'

const dataset = {
  id: 'customers.deals',
  entityType: 'customers:customer_deal',
  fields: [
    {
      key: 'status',
      labelKey: 'status',
      kind: 'enum',
      labelSource: { entityType: 'customers:customer_dictionary_entry', valueField: 'value', labelField: 'label', where: { kind: 'deal_status' } },
    },
    { key: 'title', labelKey: 'title', kind: 'text' },
  ],
} as unknown as Dataset

describe('enum labels from a label source', () => {
  it('looks the returned values up once, scoped, and keys them per field', async () => {
    const query = jest.fn(async () => ({ items: [{ value: 'in_progress', label: 'In progress' }, { value: 'open', label: 'Open' }] }))
    const labels = await resolveEnumLabels({ query } as unknown as QueryEngine, {
      dataset,
      columns: [{ key: 'status', kind: 'enum' }, { key: 'title', kind: 'text' }],
      rows: [{ status: 'in_progress' }, { status: 'open' }, { status: 'open' }, { status: null }],
      userFeatures: new Set(['customers.deals.view']),
      userId: 'user_1',
      tenantId: 'tenant_1',
      organizationId: 'org_1',
    })
    expect(query).toHaveBeenCalledTimes(1)
    expect(query).toHaveBeenCalledWith('customers:customer_dictionary_entry', expect.objectContaining({
      filters: [
        { field: 'kind', op: 'eq', value: 'deal_status' },
        { field: 'value', op: 'in', value: ['in_progress', 'open'] },
      ],
      tenantId: 'tenant_1',
      organizationId: 'org_1',
    }))
    expect(labels).toEqual({ [enumLabelKey('status', 'in_progress')]: 'In progress', [enumLabelKey('status', 'open')]: 'Open' })
    expect(formatReportValue('in_progress', { key: 'status', kind: 'enum' }, { locale: 'en', fkLabels: labels })).toBe('In progress')
    expect(formatReportValue('lost', { key: 'status', kind: 'enum' }, { locale: 'en', fkLabels: labels })).toBe('Lost')
  })

  it('never throws: a failed lookup keeps raw values', async () => {
    const query = jest.fn(async () => { throw new Error('boom') })
    const labels = await resolveEnumLabels({ query } as unknown as QueryEngine, {
      dataset,
      columns: [{ key: 'status', kind: 'enum' }],
      rows: [{ status: 'open' }],
      userFeatures: new Set(),
      tenantId: 't',
      organizationId: 'o',
    })
    expect(labels).toEqual({})
  })
})

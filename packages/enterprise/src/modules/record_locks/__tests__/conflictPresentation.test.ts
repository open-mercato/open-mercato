import { conflictFieldLabel } from '../lib/conflictPresentation'

it('uses the localized CRM column label and leaves unrelated field names untouched', () => {
  const translate = (key: string) => key === 'customers.deals.list.columns.title' ? 'Tytuł' : key
  expect(conflictFieldLabel('customers.deal', 'snapshot.deal.title', translate)).toBe('Tytuł')
  expect(conflictFieldLabel('customers.deal', 'cf_title', translate)).toBe('cf_title')
  expect(conflictFieldLabel('other.deal', 'title', translate)).toBe('title')
})

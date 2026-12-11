/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { EntityMergeForm } from '../EntityMergeForm'
import type { EntityMergePreview } from '../entityMerge'

const translate = (key: string, _fallback?: unknown, params?: Record<string, unknown>) => params?.side ? `${key} ${params.side}` : key
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => translate, useOptionalLocale: () => 'en' }))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({ useOrganizationScopeVersion: () => 0 }))
jest.mock('../../formConfig', () => ({ createPersonEditFields: () => [], createCompanyEditFields: () => [] }))
jest.mock('../../detail/DealOwnerSelect', () => ({ DealOwnerSelect: () => null }))
jest.mock('../../detail/create/dealCustomFieldControl', () => ({ DealCustomFieldControl: () => null }))
jest.mock('../../detail/hooks/useCustomerDictionary', () => ({ useCustomerDictionary: () => ({ data: { map: {} } }) }))
jest.mock('@open-mercato/ui/backend/forms', () => ({ FormHeader: () => null, FormFooter: ({ actions }: { actions: { submit: { formId: string; disabled: boolean; label: string } } }) => <button form={actions.submit.formId} type="submit" disabled={actions.submit.disabled}>{actions.submit.label}</button> }))
jest.mock('@open-mercato/ui/backend/detail', () => ({ ErrorMessage: ({ label }: { label: string }) => <p role="alert">{label}</p> }))
const record = (id: string) => ({ id, profileId: id, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', fields: { displayName: id, isActive: true }, customFields: {}, addresses: [] })
const preview: EntityMergePreview = { left: record('left'), right: record('right'), participants: [], preflight: { blockers: [], confirmations: [], notes: [], choices: [{ participantId: 'catalog', code: 'prices', label: 'Price conflict', key: 'product', left: [{ id: 'l1', updatedAt: '1', values: { unitPriceNet: 10 } }, { id: 'l2', updatedAt: '2', values: { unitPriceNet: 12 } }], right: [{ id: 'r1', updatedAt: '3', values: { unitPriceNet: 20 } }] }] } }
const props = { kind: 'people' as const, preview, customFields: [], pending: false, refreshing: false, shortcutsBlocked: false, submitError: null, onSubmit: jest.fn(async () => {}), onRefresh: jest.fn(), onCancel: jest.fn() }

test('requires an explicit full group selection, stable when survivor changes, and clears on refresh', async () => {
  const { rerender } = render(<EntityMergeForm {...props} />)
  const submit = screen.getByRole('button', { name: 'customers.people.merge.action' }) as HTMLButtonElement
  expect(submit.disabled).toBe(true)
  for (const price of ['10', '12', '20']) expect(screen.getByText(price)).toBeTruthy()
  const rightPrices = screen.getByRole('radio', { name: 'customers.merge.keepPrices customers.merge.right' })
  fireEvent.click(rightPrices)
  expect(submit.disabled).toBe(false)
  fireEvent.click(screen.getByRole('radio', { name: 'customers.merge.survivorSide customers.merge.right' }))
  expect(rightPrices.getAttribute('aria-checked')).toBe('true')
  rerender(<EntityMergeForm {...props} preview={{ ...preview }} />)
  await waitFor(() => expect(submit.disabled).toBe(true))
  expect(rightPrices.getAttribute('aria-checked')).toBe('false')
})
test('blockers prohibit submitting even after price selection', () => {
  render(<EntityMergeForm {...props} preview={{ ...preview, preflight: { ...preview.preflight, blockers: [{ participantId: 'catalog', code: 'permission', label: 'Missing permission' }] } }} />)
  fireEvent.click(screen.getByRole('radio', { name: 'customers.merge.keepPrices customers.merge.left' }))
  expect((screen.getByRole('button', { name: 'customers.people.merge.action' }) as HTMLButtonElement).disabled).toBe(true)
  expect(screen.getByText('Missing permission')).toBeTruthy()
})

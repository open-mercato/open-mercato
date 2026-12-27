/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { EntityMergeForm } from '../EntityMergeForm'
import type { EntityMergeKind, EntityMergePreview } from '../entityMerge'

const translate = (key: string, _fallback?: unknown, params?: Record<string, unknown>) => {
  if (key === 'customers.merge.referenceCounts') return `counts source=${params?.source} survivor=${params?.survivor} overlap=${params?.overlap}`
  if (key === 'customers.merge.identicalHidden') return `hidden=${params?.count}`
  return params?.side ? `${key} ${params.side}` : key
}
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => translate, useOptionalLocale: () => 'en' }))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({ useOrganizationScopeVersion: () => 0 }))
jest.mock('next/link', () => {
  const React = require('react')
  return React.forwardRef(({ children, href, ...rest }: { children: React.ReactNode; href?: string }, ref: React.ForwardedRef<HTMLAnchorElement>) =>
    <a href={typeof href === 'string' ? href : String(href)} ref={ref} {...rest}>{children}</a>)
})
jest.mock('../../formConfig', () => ({ createPersonEditFields: () => [], createCompanyEditFields: () => [] }))
jest.mock('../../detail/DealOwnerSelect', () => ({ DealOwnerSelect: () => null }))
jest.mock('../../detail/create/dealCustomFieldControl', () => ({ DealCustomFieldControl: () => null }))
jest.mock('../../detail/hooks/useCustomerDictionary', () => ({ useCustomerDictionary: () => ({ data: { map: {} } }) }))
jest.mock('@open-mercato/ui/backend/forms', () => ({
  FormHeader: () => null,
  FormFooter: ({ actions }: { actions: { submit: { formId: string; disabled: boolean; label: string; ariaDescribedBy?: string; 'aria-describedby'?: string } } }) =>
    <button form={actions.submit.formId} type="submit" disabled={actions.submit.disabled} aria-describedby={actions.submit['aria-describedby'] ?? actions.submit.ariaDescribedBy}>{actions.submit.label}</button>,
}))
jest.mock('@open-mercato/ui/backend/detail', () => ({ ErrorMessage: ({ label }: { label: string }) => <p role="alert">{label}</p> }))
const record = (id: string, fields: Record<string, unknown> = { displayName: id, isActive: true }) => ({ id, profileId: id, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', fields, customFields: {}, addresses: [] })
const priceChoice = { participantId: 'catalog', code: 'prices', label: 'Price conflict', key: 'product', left: [{ id: 'l1', updatedAt: '1', values: { unitPriceNet: 10 } }, { id: 'l2', updatedAt: '2', values: { unitPriceNet: 12 } }], right: [{ id: 'r1', updatedAt: '3', values: { unitPriceNet: 20 } }] }
const noRequirements = { blockers: [], confirmations: [], notes: [], choices: [] }
const preview: EntityMergePreview = { left: record('left'), right: record('right'), participants: [], preflight: { ...noRequirements, choices: [priceChoice] } }
const props = { kind: 'people' as const, preview, customFields: [], pending: false, refreshing: false, shortcutsBlocked: false, submitError: null, onSubmit: jest.fn(async () => {}), onRefresh: jest.fn(), onCancel: jest.fn() }
const withPreflight = (preflight: Partial<EntityMergePreview['preflight']>, extra: Partial<EntityMergePreview> = {}): EntityMergePreview => ({ ...preview, ...extra, preflight: { ...noRequirements, ...preflight } })
const submitButton = () => screen.getByRole('button', { name: 'customers.people.merge.action' }) as HTMLButtonElement
const keepPrices = (side: 'left' | 'right') => screen.getByRole('radio', { name: `customers.merge.keepPrices customers.merge.${side}` })
const survivorRadio = (side: 'left' | 'right') => screen.getByRole('radio', { name: `customers.merge.survivorSide customers.merge.${side}` })

test('requires an explicit full group selection, stable when survivor changes, and clears on refresh', async () => {
  const { rerender } = render(<EntityMergeForm {...props} />)
  const submit = submitButton()
  expect(submit.disabled).toBe(true)
  for (const price of ['10', '12', '20']) expect(screen.getByText(price)).toBeTruthy()
  const rightPrices = keepPrices('right')
  fireEvent.click(rightPrices)
  expect(submit.disabled).toBe(false)
  fireEvent.click(survivorRadio('right'))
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

describe('survivor switch and price choices (#12461 S-08)', () => {
  const left = withPreflight({ choices: [priceChoice] }, { survivorId: 'left' })
  const right = withPreflight({ choices: [priceChoice] }, { survivorId: 'right' })

  it('preserves a still-valid price choice when the directional preview flips left -> right', async () => {
    const { rerender } = render(<EntityMergeForm {...props} preview={left} />)
    fireEvent.click(keepPrices('right'))
    expect(submitButton().disabled).toBe(false)
    fireEvent.click(survivorRadio('right'))
    rerender(<EntityMergeForm {...props} preview={{ ...right }} />)
    await waitFor(() => expect(survivorRadio('right').getAttribute('aria-checked')).toBe('true'))
    expect(keepPrices('right').getAttribute('aria-checked')).toBe('true')
    expect(submitButton().disabled).toBe(false)
  })

  it('preserves a still-valid price choice when the directional preview flips right -> left', async () => {
    const { rerender } = render(<EntityMergeForm {...props} preview={right} />)
    fireEvent.click(keepPrices('left'))
    expect(submitButton().disabled).toBe(false)
    rerender(<EntityMergeForm {...props} preview={{ ...left }} />)
    await waitFor(() => expect(keepPrices('left').getAttribute('aria-checked')).toBe('true'))
    expect(submitButton().disabled).toBe(false)
  })

  it('drops a price choice whose group membership changed during a direction switch', async () => {
    const { rerender } = render(<EntityMergeForm {...props} preview={left} />)
    fireEvent.click(keepPrices('left'))
    expect(submitButton().disabled).toBe(false)
    const changed = withPreflight({ choices: [{ ...priceChoice, right: [{ id: 'r1', updatedAt: '99', values: { unitPriceNet: 21 } }] }] }, { survivorId: 'right' })
    rerender(<EntityMergeForm {...props} preview={changed} />)
    await waitFor(() => expect(submitButton().disabled).toBe(true))
    expect(keepPrices('left').getAttribute('aria-checked')).toBe('false')
  })

  it('clears price choices on an explicit refresh that keeps the same survivor', async () => {
    const { rerender } = render(<EntityMergeForm {...props} preview={left} />)
    fireEvent.click(keepPrices('left'))
    expect(submitButton().disabled).toBe(false)
    rerender(<EntityMergeForm {...props} preview={{ ...left }} />)
    await waitFor(() => expect(submitButton().disabled).toBe(true))
    expect(keepPrices('left').getAttribute('aria-checked')).toBe('false')
  })

  it('resets accepted confirmations when the preview reloads', async () => {
    const confirmations = [{ participantId: 'customer_accounts', code: 'customer_accounts.portal_transfer', label: 'Transfer portal account' }]
    const base = withPreflight({ confirmations }, { survivorId: 'left' })
    const { rerender } = render(<EntityMergeForm {...props} preview={base} />)
    expect(submitButton().disabled).toBe(true)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Transfer portal account' }))
    expect(submitButton().disabled).toBe(false)
    rerender(<EntityMergeForm {...props} preview={withPreflight({ confirmations }, { survivorId: 'right' })} />)
    await waitFor(() => expect(submitButton().disabled).toBe(true))
  })

  describe('participant counts', () => {
    const participant = { participantId: 'sales', label: 'Sales documents', sourceCount: 5, survivorCount: 2, overlapCount: 1 }
    const countsText = () => screen.getByText(/^counts /).textContent

    it('shows server counts as-is when the preview matches the selected survivor', () => {
      render(<EntityMergeForm {...props} preview={withPreflight({}, { survivorId: 'left', participants: [participant] })} />)
      expect(countsText()).toBe('counts source=5 survivor=2 overlap=1')
    })

    it('swaps counts only while the preview still describes the previous direction', () => {
      render(<EntityMergeForm {...props} preview={withPreflight({}, { survivorId: 'left', participants: [participant] })} />)
      fireEvent.click(survivorRadio('right'))
      expect(countsText()).toBe('counts source=2 survivor=5 overlap=1')
    })

    it('does not swap a second time once the directional preview for the new survivor arrives', async () => {
      const { rerender } = render(<EntityMergeForm {...props} preview={withPreflight({}, { survivorId: 'left', participants: [participant] })} />)
      fireEvent.click(survivorRadio('right'))
      rerender(<EntityMergeForm {...props} preview={withPreflight({}, { survivorId: 'right', participants: [{ ...participant, sourceCount: 2, survivorCount: 5 }] })} />)
      await waitFor(() => expect(countsText()).toBe('counts source=2 survivor=5 overlap=1'))
    })

    it('falls back to the selected side when the preview has no survivorId (legacy payload)', () => {
      render(<EntityMergeForm {...props} preview={withPreflight({}, { survivorId: undefined, participants: [participant] })} />)
      expect(countsText()).toBe('counts source=5 survivor=2 overlap=1')
      fireEvent.click(survivorRadio('right'))
      expect(countsText()).toBe('counts source=2 survivor=5 overlap=1')
    })
  })
})

describe('identical records empty state (#12463)', () => {
  const same = { displayName: 'Same', isActive: true }
  const identical = withPreflight({}, { left: record('left', same), right: record('right', same) })
  const differencesToggle = () => screen.getByRole('checkbox', { name: 'customers.merge.differencesOnly' })

  it('renders the no-differences notice instead of a blank list when every row is identical', () => {
    render(<EntityMergeForm {...props} preview={identical} />)
    expect(screen.getByText('customers.merge.noDifferences')).toBeTruthy()
    expect(screen.queryByRole('radiogroup', { name: 'customers.merge.fields.displayName' })).toBeNull()
  })

  it('shows the identical-hidden count but not the empty state when only some rows are hidden', () => {
    render(<EntityMergeForm {...props} preview={withPreflight({})} />)
    expect(screen.queryByText('customers.merge.noDifferences')).toBeNull()
    expect(screen.getByText(/^hidden=\d+$/)).toBeTruthy()
    expect(screen.getByRole('radiogroup', { name: 'customers.merge.fields.displayName' })).toBeTruthy()
  })

  it('lists every field and drops both notices when Show differences only is turned off', () => {
    render(<EntityMergeForm {...props} preview={identical} />)
    fireEvent.click(differencesToggle())
    expect(screen.queryByText('customers.merge.noDifferences')).toBeNull()
    expect(screen.queryByText(/^hidden=/)).toBeNull()
    expect(screen.getByRole('radiogroup', { name: 'customers.merge.fields.displayName' })).toBeTruthy()
  })
})

describe('requirements hint (#12463)', () => {
  const hint = () => screen.queryByText('customers.merge.requirementsHint')

  it('is hidden when there are no blockers, confirmations or choices', () => {
    render(<EntityMergeForm {...props} preview={withPreflight({})} />)
    expect(hint()).toBeNull()
    expect(submitButton().disabled).toBe(false)
  })

  it('is hidden when the preflight only contains informational notes', () => {
    render(<EntityMergeForm {...props} preview={withPreflight({ notes: [{ participantId: 'x', code: 'info', label: 'Heads up' }] })} />)
    expect(screen.getByText('Heads up')).toBeTruthy()
    expect(hint()).toBeNull()
  })

  it.each([
    ['a blocker', { blockers: [{ participantId: 'x', code: 'permission', label: 'Missing permission' }] }],
    ['a confirmation', { confirmations: [{ participantId: 'x', code: 'confirm', label: 'Please confirm' }] }],
    ['a price choice', { choices: [priceChoice] }],
  ])('is shown when there is %s', (_name, preflight) => {
    render(<EntityMergeForm {...props} preview={withPreflight(preflight)} />)
    expect(hint()).toBeTruthy()
  })
})

describe('aria-describedby on the Merge submit button (#12464)', () => {
  const describedBy = 'entity-merge-requirements'
  const formEl = () => document.querySelector('form') as HTMLFormElement

  it('points the disabled submit button and the form at the requirements container when blocked by a blocker', () => {
    render(<EntityMergeForm {...props} preview={withPreflight({ blockers: [{ participantId: 'x', code: 'permission', label: 'Missing permission' }] })} />)
    expect(submitButton().disabled).toBe(true)
    expect(submitButton().getAttribute('aria-describedby')).toBe(describedBy)
    expect(formEl().getAttribute('aria-describedby')).toBe(describedBy)
    const target = document.getElementById(describedBy)!
    expect(target).toBeTruthy()
    expect(target.textContent).toContain('Missing permission')
  })

  it('is set while a confirmation is unaccepted and removed once accepted', () => {
    render(<EntityMergeForm {...props} preview={withPreflight({ confirmations: [{ participantId: 'x', code: 'confirm', label: 'Please confirm' }] })} />)
    expect(submitButton().disabled).toBe(true)
    expect(submitButton().getAttribute('aria-describedby')).toBe(describedBy)
    expect(document.getElementById(describedBy)!.textContent).toContain('Please confirm')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Please confirm' }))
    expect(submitButton().disabled).toBe(false)
    expect(submitButton().hasAttribute('aria-describedby')).toBe(false)
    expect(formEl().hasAttribute('aria-describedby')).toBe(false)
  })

  it('is set while a price choice is unresolved and removed once resolved', () => {
    render(<EntityMergeForm {...props} preview={withPreflight({ choices: [priceChoice] })} />)
    expect(submitButton().disabled).toBe(true)
    expect(submitButton().getAttribute('aria-describedby')).toBe(describedBy)
    expect(document.getElementById(describedBy)!.textContent).toContain('Price conflict')
    fireEvent.click(keepPrices('left'))
    expect(submitButton().disabled).toBe(false)
    expect(submitButton().hasAttribute('aria-describedby')).toBe(false)
  })

  it('is omitted when nothing blocks the merge', () => {
    render(<EntityMergeForm {...props} preview={withPreflight({})} />)
    expect(submitButton().disabled).toBe(false)
    expect(submitButton().hasAttribute('aria-describedby')).toBe(false)
    expect(formEl().hasAttribute('aria-describedby')).toBe(false)
  })

  it('does not describe an enabled button by pending-only state', () => {
    render(<EntityMergeForm {...props} pending preview={withPreflight({})} />)
    expect(submitButton().disabled).toBe(true)
    expect(submitButton().hasAttribute('aria-describedby')).toBe(false)
  })
})

describe('open-record links use the -v2 detail pages (#12460)', () => {
  const hrefs = (kind: EntityMergeKind) => {
    render(<EntityMergeForm {...props} kind={kind} preview={withPreflight({})} />)
    return screen.getAllByRole('link', { name: 'customers.merge.open' }).map((link) => link.getAttribute('href'))
  }

  it('links company records to /backend/customers/companies-v2/<id>', () => {
    expect(hrefs('companies')).toEqual(['/backend/customers/companies-v2/left', '/backend/customers/companies-v2/right'])
  })

  it('links person records to /backend/customers/people-v2/<id>', () => {
    expect(hrefs('people')).toEqual(['/backend/customers/people-v2/left', '/backend/customers/people-v2/right'])
  })
})

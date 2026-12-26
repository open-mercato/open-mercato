/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { EntityMergeForm } from '../EntityMergeForm'
import type { EntityMergeKind, EntityMergePreview } from '../entityMerge'

// Real formConfig + real DealCustomFieldControl: this suite verifies the accessible
// required/invalid/focus behaviour of Custom inputs (#12466) end to end inside the merge form.
const translate = (key: string, fallback?: unknown, params?: Record<string, unknown>) =>
  typeof fallback === 'string' ? fallback : params ? `${key} ${Object.values(params).join(' ')}` : key
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => translate, useOptionalLocale: () => 'en', useLocale: () => 'en' }))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({ useOrganizationScopeVersion: () => 0 }))
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock('next/link', () => {
  const React = require('react')
  return React.forwardRef(({ children, href, ...rest }: { children: React.ReactNode; href?: string }, ref: React.ForwardedRef<HTMLAnchorElement>) =>
    <a href={typeof href === 'string' ? href : String(href)} ref={ref} {...rest}>{children}</a>)
})
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({ useBackendChrome: () => ({ payload: { grantedFeatures: [] }, isReady: true }) }))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({ useConfirmDialog: () => ({ confirm: async () => true, ConfirmDialogElement: null }) }))
jest.mock('@open-mercato/ui/backend/fields/registry', () => ({ loadGeneratedFieldRegistrations: async () => {} }))
jest.mock('../../AddressTiles', () => ({ CustomerAddressTiles: () => null }))
jest.mock('../../detail/RolesSection', () => ({ RolesSection: () => null }))
jest.mock('../../detail/DealOwnerSelect', () => ({ DealOwnerSelect: () => null }))
jest.mock('../../detail/CompanyRelationshipTypeField', () => ({ CompanyRelationshipTypeField: () => null }))
jest.mock('../../detail/hooks/useCustomerDictionary', () => ({ useCustomerDictionary: () => ({ data: { map: {} } }) }))
jest.mock('../../../backend/hooks/useEmailDuplicateCheck', () => ({ useEmailDuplicateCheck: () => ({ duplicate: null, checking: false }) }))
jest.mock('@open-mercato/ui/backend/forms', () => ({
  FormHeader: () => null,
  FormFooter: ({ actions }: { actions: { submit: { formId: string; disabled: boolean; label: string; ariaDescribedBy?: string } } }) =>
    <button form={actions.submit.formId} type="submit" disabled={actions.submit.disabled} aria-describedby={actions.submit.ariaDescribedBy}>{actions.submit.label}</button>,
}))
jest.mock('@open-mercato/ui/backend/detail', () => ({ ErrorMessage: ({ label }: { label: string }) => <p role="alert">{label}</p> }))

const record = (id: string, fields: Record<string, unknown>) => ({
  id, profileId: id, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  fields: { isActive: true, ...fields }, customFields: {}, addresses: [],
})
const emptyPreflight = { blockers: [], confirmations: [], notes: [], choices: [] }
function previewOf(left: Record<string, unknown>, right: Record<string, unknown>): EntityMergePreview {
  return { left: record('left', left), right: record('right', right), survivorId: 'left', participants: [], preflight: emptyPreflight }
}
function renderForm(kind: EntityMergeKind, preview: EntityMergePreview, onSubmit = jest.fn(async () => {})) {
  render(<EntityMergeForm kind={kind} preview={preview} customFields={[]} pending={false} refreshing={false} shortcutsBlocked={false} submitError={null} onSubmit={onSubmit} onRefresh={jest.fn()} onCancel={jest.fn()} />)
  return onSubmit
}
const section = (key: string) => document.querySelector<HTMLElement>(`[data-merge-field="${key}"]`)!
const chooseCustom = (key: string) => fireEvent.click(within(section(key)).getByRole('radio', { name: /customers\.merge\.customField/ }))
const submitButton = () => screen.getByRole('button', { name: /merge\.action/ })
const clickSubmit = () => fireEvent.click(submitButton())

describe.each([
  ['people' as const, { firstName: 'A', lastName: 'B' }],
  ['companies' as const, { relationshipType: [] }],
])('EntityMergeForm Custom inputs a11y (%s)', (kind, extra) => {
  const build = (overrides: { left?: Record<string, unknown>; right?: Record<string, unknown> } = {}) => previewOf(
    { displayName: 'Left name', primaryEmail: 'left@example.com', ...extra, ...overrides.left },
    { displayName: 'Right name', primaryEmail: 'right@example.com', ...extra, ...overrides.right },
  )

  it('marks the Custom Display name input as required', () => {
    renderForm(kind, build())
    chooseCustom('displayName')
    const input = within(section('displayName')).getByRole('textbox')
    expect(input).toHaveAttribute('aria-required', 'true')
    expect(input).not.toHaveAttribute('aria-invalid')
    expect(document.querySelector('form')).toHaveAttribute('novalidate')
  })

  it('flags an empty required Display name, links the inline error and moves focus to the input', async () => {
    const onSubmit = renderForm(kind, build())
    chooseCustom('displayName')
    const input = within(section('displayName')).getByRole('textbox') as HTMLInputElement
    fireEvent.change(input, { target: { value: '' } })
    clickSubmit()
    await waitFor(() => expect(input).toHaveAttribute('aria-invalid', 'true'))
    const error = within(section('displayName')).getByText('This field is required')
    expect(error.tagName).toBe('P')
    expect(input.getAttribute('aria-describedby')).toContain(error.id)
    await waitFor(() => expect(document.activeElement).toBe(input))
    expect(onSubmit).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toBeTruthy()
  })

  it('clears the invalid state once the user types a value', async () => {
    renderForm(kind, build())
    chooseCustom('displayName')
    const input = within(section('displayName')).getByRole('textbox') as HTMLInputElement
    fireEvent.change(input, { target: { value: '' } })
    clickSubmit()
    await waitFor(() => expect(input).toHaveAttribute('aria-invalid', 'true'))
    fireEvent.change(input, { target: { value: 'Fixed' } })
    await waitFor(() => expect(input).not.toHaveAttribute('aria-invalid'))
    expect(within(section('displayName')).queryByText('This field is required')).toBeNull()
  })

  it('flags an invalid Custom Primary email, links the inline error and focuses the email input', async () => {
    const onSubmit = renderForm(kind, build())
    chooseCustom('primaryEmail')
    const input = within(section('primaryEmail')).getByRole('textbox') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'not-an-email' } })
    clickSubmit()
    await waitFor(() => expect(input).toHaveAttribute('aria-invalid', 'true'))
    const error = section('primaryEmail').querySelector('p[id]') as HTMLElement
    expect(error).toBeTruthy()
    expect(error.textContent?.trim()).toBeTruthy()
    expect(input.getAttribute('aria-describedby')).toContain(error.id)
    await waitFor(() => expect(document.activeElement).toBe(input))
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('does not mark nullable fields (e.g. Primary email) as required and submits a valid custom email', async () => {
    const onSubmit = renderForm(kind, build())
    chooseCustom('primaryEmail')
    const input = within(section('primaryEmail')).getByRole('textbox') as HTMLInputElement
    expect(input).not.toHaveAttribute('aria-required')
    fireEvent.change(input, { target: { value: 'custom@example.com' } })
    clickSubmit()
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const request = (onSubmit.mock.calls as unknown as Array<[{ values: Record<string, unknown> }]>)[0][0]
    expect(request.values.primaryEmail).toBe('custom@example.com')
    expect(request.values.displayName).toBe('Left name')
  })

  it('keeps an edited identical row visible while filtering and focuses it on error', async () => {
    const same = { primaryEmail: 'same@example.com' }
    renderForm(kind, build({ left: same, right: same }))
    expect(section('primaryEmail')).toBeNull()
    const toggle = screen.getByRole('checkbox', { name: 'customers.merge.differencesOnly' })
    fireEvent.click(toggle)
    chooseCustom('primaryEmail')
    fireEvent.change(within(section('primaryEmail')).getByRole('textbox'), { target: { value: 'bad' } })
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    clickSubmit()
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    const input = within(section('primaryEmail')).getByRole('textbox')
    await waitFor(() => expect(input).toHaveAttribute('aria-invalid', 'true'))
    await waitFor(() => expect(document.activeElement).toBe(input))
  })
})

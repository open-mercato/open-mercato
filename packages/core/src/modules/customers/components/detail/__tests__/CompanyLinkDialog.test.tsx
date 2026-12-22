/** @jest-environment jsdom */

import * as React from 'react'

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (_key: string, fallback?: string, params?: Record<string, unknown>) =>
    (fallback ?? _key).replace(/\{\{(\w+)\}\}/g, (match, name) => (params && name in params ? String(params[name]) : match))
  return { useT: () => translate }
})

jest.mock('@open-mercato/ui/primitives/select', () => ({
  Select: ({ value, onValueChange, disabled, children }: { value?: string; onValueChange?: (value: string) => void; disabled?: boolean; children: React.ReactNode }) => (
    <select data-testid="company-link-type" value={value ?? ''} disabled={disabled} onChange={(event) => onValueChange?.(event.target.value)}>
      <option value="" />
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => <option value={value}>{children}</option>,
}))

type PickerProps = {
  companyId?: string
  organizationId: string | null
  value: string | null
  onChange: (id: string | null, displayName: string) => void
  labels?: { label?: string; placeholder?: string }
}
const mockPickerProps: PickerProps[] = []
jest.mock('../ParentCompanySelectField', () => ({
  ParentCompanySelectField: (props: PickerProps) => {
    mockPickerProps.push(props)
    return (
      <button type="button" data-testid="company-picker" onClick={() => props.onChange('company-picked', 'Picked Co')}>
        {props.labels?.placeholder}
      </button>
    )
  },
}))

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { CompanyLinkDialog, describeCompanyLink } from '../CompanyLinkDialog'
import type { CompanyLinkRow, CompanyLinkTypeOption } from '../companyLinkTypes'

const FRANCHISE: CompanyLinkTypeOption = {
  id: 'type-franchise',
  name: 'Franchise',
  dependencyType: 'parent_child',
  parentLabel: 'Franchisor',
  childLabel: 'Franchisee',
  updatedAt: '2026-12-01T09:00:00.000Z',
  usageCount: 1,
}
const PARTNER: CompanyLinkTypeOption = { ...FRANCHISE, id: 'type-partner', name: 'Partner', dependencyType: 'equal', parentLabel: null, childLabel: null }

const LINK = {
  id: 'link-1',
  updatedAt: '2026-12-01T10:00:00.000Z',
  role: 'child',
  label: 'Franchisee',
  linkType: { id: 'type-franchise', name: 'Franchise', dependencyType: 'parent_child', parentLabel: 'Franchisor', childLabel: 'Franchisee' },
  relatedCompany: { id: 'company-related', displayName: 'Related Retail', deletedAt: null },
} as CompanyLinkRow

function renderDialog(overrides: Partial<React.ComponentProps<typeof CompanyLinkDialog>> = {}) {
  const onSubmit = jest.fn(async () => ({ ok: true as const }))
  const onOpenChange = jest.fn()
  render(
    <CompanyLinkDialog
      open
      companyId="company-self"
      companyName="Self Co"
      organizationId="org-1"
      link={null}
      types={[FRANCHISE, PARTNER]}
      onOpenChange={onOpenChange}
      onSubmit={onSubmit}
      {...overrides}
    />,
  )
  return { onSubmit, onOpenChange }
}

function submitButton(): HTMLButtonElement {
  return screen.getByTestId('company-link-submit') as HTMLButtonElement
}

beforeEach(() => {
  mockPickerProps.length = 0
})

describe('CompanyLinkDialog add mode', () => {
  it('forgets the direction when another type is chosen', async () => {
    const agency: CompanyLinkTypeOption = { ...FRANCHISE, id: 'type-agency', name: 'Agency', parentLabel: 'Principal', childLabel: 'Agent' }
    renderDialog({ types: [FRANCHISE, agency] })
    await screen.findByTestId('company-link-dialog')
    fireEvent.change(screen.getByTestId('company-link-type'), { target: { value: 'type-franchise' } })
    fireEvent.click(screen.getByTestId('company-link-company-is-parent'))
    expect(screen.getByTestId('company-link-company-is-parent').getAttribute('data-state')).toBe('checked')
    fireEvent.change(screen.getByTestId('company-link-type'), { target: { value: 'type-agency' } })
    expect(screen.getByTestId('company-link-company-is-parent').getAttribute('data-state')).toBe('unchecked')
    expect(screen.getByTestId('company-link-company-is-child').getAttribute('data-state')).toBe('unchecked')
    expect(screen.getByRole('radiogroup', { name: 'Self Co is the' })).toBeTruthy()
  })

  it('asks for the type and direction before the company and preselects neither', async () => {
    const { onSubmit } = renderDialog()
    const dialog = await screen.findByTestId('company-link-dialog')
    expect(dialog.getAttribute('data-mode')).toBe('add')
    expect((screen.getByTestId('company-link-type') as HTMLSelectElement).value).toBe('')
    expect(screen.queryByTestId('company-link-company-is-parent')).toBeNull()
    expect(submitButton().disabled).toBe(true)

    fireEvent.change(screen.getByTestId('company-link-type'), { target: { value: 'type-franchise' } })
    const parentOption = screen.getByTestId('company-link-company-is-parent')
    const childOption = screen.getByTestId('company-link-company-is-child')
    expect(parentOption.getAttribute('data-state')).toBe('unchecked')
    expect(childOption.getAttribute('data-state')).toBe('unchecked')
    expect(dialog.textContent).toContain('Self Co is the')
    const typePosition = screen.getByTestId('company-link-type').compareDocumentPosition(parentOption)
    const pickerPosition = parentOption.compareDocumentPosition(screen.getByTestId('company-picker'))
    expect(typePosition & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(pickerPosition & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    fireEvent.click(screen.getByTestId('company-picker'))
    expect(submitButton().disabled).toBe(true)
    expect(screen.queryByTestId('company-link-summary')).toBeNull()

    fireEvent.click(childOption)
    expect(screen.getByTestId('company-link-summary').textContent).toBe('Self Co is the Franchisee of Picked Co.')
    expect(submitButton().disabled).toBe(false)
    fireEvent.click(submitButton())
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith(
        { type: FRANCHISE, relatedRole: 'parent', relatedCompany: { id: 'company-picked', displayName: 'Picked Co' } },
        null,
      ),
    )
  })

  it('searches companies of the viewed company organization and excludes the company itself', async () => {
    renderDialog()
    await screen.findByTestId('company-link-dialog')
    expect(mockPickerProps.at(-1)).toEqual(expect.objectContaining({ companyId: 'company-self', organizationId: 'org-1', value: null }))
    expect(mockPickerProps.at(-1)?.labels).toEqual(expect.objectContaining({ label: 'Company', placeholder: 'Search for a company' }))
  })

  it('needs no direction for an equal type and reads the result back', async () => {
    const { onSubmit, onOpenChange } = renderDialog()
    const dialog = await screen.findByTestId('company-link-dialog')
    fireEvent.change(screen.getByTestId('company-link-type'), { target: { value: 'type-partner' } })
    expect(screen.queryByTestId('company-link-company-is-parent')).toBeNull()
    fireEvent.click(screen.getByTestId('company-picker'))
    expect(screen.getByTestId('company-link-summary').textContent).toBe('Self Co and Picked Co are related as Partner.')
    fireEvent.keyDown(dialog, { key: 'Enter', metaKey: true })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0][0]).toEqual(expect.objectContaining({ type: PARTNER, relatedCompany: { id: 'company-picked', displayName: 'Picked Co' } }))
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
  })

  it('locks the relationship type while the save is running', async () => {
    let finish: (result: { ok: true }) => void = () => undefined
    const onSubmit = jest.fn(() => new Promise<{ ok: true }>((resolve) => { finish = resolve }))
    const { onOpenChange } = renderDialog({ types: [PARTNER], onSubmit })
    await screen.findByTestId('company-link-dialog')
    fireEvent.click(screen.getByTestId('company-picker'))
    const select = screen.getByTestId('company-link-type') as HTMLSelectElement
    expect(select.disabled).toBe(false)
    fireEvent.click(submitButton())
    await waitFor(() => expect(select.disabled).toBe(true))
    finish({ ok: true })
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
  })

  it('preselects the type only when it is the single one available', async () => {
    renderDialog({ types: [PARTNER] })
    await screen.findByTestId('company-link-dialog')
    expect((screen.getByTestId('company-link-type') as HTMLSelectElement).value).toBe('type-partner')
    expect(submitButton().disabled).toBe(true)
  })

  it('keeps the dialog open with the reason until the form changes', async () => {
    const onSubmit = jest.fn(async () => ({ ok: false as const, message: 'Picked Co already has a parent of this relationship type.' }))
    const { onOpenChange } = renderDialog({ onSubmit })
    await screen.findByTestId('company-link-dialog')
    fireEvent.change(screen.getByTestId('company-link-type'), { target: { value: 'type-partner' } })
    fireEvent.click(screen.getByTestId('company-picker'))
    fireEvent.click(submitButton())
    const error = await screen.findByTestId('company-link-error')
    expect(error.textContent).toContain('Picked Co already has a parent of this relationship type.')
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
    fireEvent.change(screen.getByTestId('company-link-type'), { target: { value: 'type-franchise' } })
    expect(screen.queryByTestId('company-link-error')).toBeNull()
  })

  it('requires a fresh direction when the save reports a changed type', async () => {
    const onSubmit = jest.fn(async () => ({ ok: false as const, message: 'type changed', directionOutdated: true }))
    renderDialog({ onSubmit })
    await screen.findByTestId('company-link-dialog')
    fireEvent.change(screen.getByTestId('company-link-type'), { target: { value: 'type-franchise' } })
    fireEvent.click(screen.getByTestId('company-link-company-is-parent'))
    fireEvent.click(screen.getByTestId('company-picker'))
    fireEvent.click(submitButton())
    expect((await screen.findByTestId('company-link-error')).textContent).toContain('type changed')
    expect(screen.getByTestId('company-link-company-is-parent').getAttribute('data-state')).toBe('unchecked')
    expect(submitButton().disabled).toBe(true)
  })

  it('drops the chosen direction when the labels of the selected type change while the form is open', async () => {
    const props = { open: true, companyId: 'company-self', companyName: 'Self Co', organizationId: 'org-1', link: LINK, onOpenChange: jest.fn(), onSubmit: jest.fn() }
    const { rerender } = render(<CompanyLinkDialog {...props} types={[FRANCHISE]} />)
    await screen.findByTestId('company-link-dialog')
    expect(submitButton().disabled).toBe(false)
    rerender(<CompanyLinkDialog {...props} types={[{ ...FRANCHISE, name: 'Franchising', updatedAt: '2026-12-01T10:30:00.000Z' }]} />)
    expect(submitButton().disabled).toBe(false)
    rerender(<CompanyLinkDialog {...props} types={[{ ...FRANCHISE, parentLabel: 'Franchisee', childLabel: 'Franchisor' }]} />)
    expect(screen.getByTestId('company-link-company-is-parent').getAttribute('data-state')).toBe('unchecked')
    expect(submitButton().disabled).toBe(true)
  })

  it('does not submit with Cmd/Ctrl+Enter while the form is incomplete', async () => {
    const { onSubmit } = renderDialog()
    const dialog = await screen.findByTestId('company-link-dialog')
    fireEvent.keyDown(dialog, { key: 'Enter', ctrlKey: true })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(onSubmit).not.toHaveBeenCalled()
  })
})

describe('CompanyLinkDialog edit mode', () => {
  it('starts from the current type and direction, shows the company once as a field and submits a flipped direction', async () => {
    const { onSubmit, onOpenChange } = renderDialog({ link: LINK })
    const dialog = await screen.findByTestId('company-link-dialog')
    expect(dialog.getAttribute('data-mode')).toBe('edit')
    expect(screen.getByTestId('company-link-related-company').textContent).toBe('Related Retail')
    expect(screen.queryByTestId('company-picker')).toBeNull()
    expect(screen.getByTestId('company-link-company-is-parent').getAttribute('data-state')).toBe('checked')
    expect(screen.getByTestId('company-link-summary').textContent).toBe('Self Co is the Franchisor of Related Retail.')
    fireEvent.click(screen.getByTestId('company-link-company-is-child'))
    fireEvent.keyDown(dialog, { key: 'Enter', metaKey: true })
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith(
        { type: FRANCHISE, relatedRole: 'parent', relatedCompany: { id: 'company-related', displayName: 'Related Retail' } },
        LINK,
      ),
    )
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
  })

  it('asks for a direction when an equal relationship switches to a parent and child type', async () => {
    const peer = { ...LINK, role: 'peer', label: 'Partner', linkType: { ...LINK.linkType, id: 'type-partner', name: 'Partner', dependencyType: 'equal' } } as CompanyLinkRow
    renderDialog({ link: peer })
    await screen.findByTestId('company-link-dialog')
    expect(submitButton().disabled).toBe(false)
    fireEvent.change(screen.getByTestId('company-link-type'), { target: { value: 'type-franchise' } })
    expect(submitButton().disabled).toBe(true)
    fireEvent.click(screen.getByTestId('company-link-company-is-parent'))
    expect(submitButton().disabled).toBe(false)
  })

  it('closes without a request when nothing changed', async () => {
    const { onSubmit, onOpenChange } = renderDialog({ link: LINK })
    const dialog = await screen.findByTestId('company-link-dialog')
    fireEvent.keyDown(dialog, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('stays open without a message when the save is handled elsewhere', async () => {
    const onSubmit = jest.fn(async () => ({ ok: false as const }))
    const { onOpenChange } = renderDialog({ link: LINK, onSubmit })
    const dialog = await screen.findByTestId('company-link-dialog')
    fireEvent.click(screen.getByTestId('company-link-company-is-child'))
    fireEvent.keyDown(dialog, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
    expect(screen.queryByTestId('company-link-error')).toBeNull()
  })

  it('closes without saving on Escape', async () => {
    const { onSubmit, onOpenChange } = renderDialog({ link: LINK })
    const dialog = await screen.findByTestId('company-link-dialog')
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    expect(onSubmit).not.toHaveBeenCalled()
  })
})

describe('describeCompanyLink', () => {
  const translate = (_key: string, fallback?: string, params?: Record<string, unknown>) =>
    (fallback ?? _key).replace(/\{\{(\w+)\}\}/g, (match, name) => (params && name in params ? String(params[name]) : match))

  it('uses the side label of the viewed company', () => {
    const input = { companyName: 'Atlas', relatedName: 'Tech', type: FRANCHISE }
    expect(describeCompanyLink(translate as never, { ...input, relatedRole: 'parent' })).toBe('Atlas is the Franchisee of Tech.')
    expect(describeCompanyLink(translate as never, { ...input, relatedRole: 'child' })).toBe('Atlas is the Franchisor of Tech.')
    expect(describeCompanyLink(translate as never, { ...input, relatedRole: null })).toBeNull()
  })
})

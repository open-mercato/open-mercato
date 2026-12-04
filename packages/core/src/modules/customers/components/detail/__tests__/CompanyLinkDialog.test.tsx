/** @jest-environment jsdom */

import * as React from 'react'

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (_key: string, fallback?: string, params?: Record<string, unknown>) =>
    (fallback ?? _key).replace(/\{\{(\w+)\}\}/g, (match, name) => (params && name in params ? String(params[name]) : match))
  return { useT: () => translate }
})

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { CompanyLinkDialog } from '../CompanyLinkDialog'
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

const LINK = {
  id: 'link-1',
  updatedAt: '2026-12-01T10:00:00.000Z',
  role: 'child',
  label: 'Franchisee',
  linkType: { id: 'type-franchise', name: 'Franchise', dependencyType: 'parent_child', parentLabel: 'Franchisor', childLabel: 'Franchisee' },
  relatedCompany: { id: 'company-related', displayName: 'Related Retail', deletedAt: null },
} as CompanyLinkRow

function renderDialog(overrides: Partial<React.ComponentProps<typeof CompanyLinkDialog>> = {}) {
  const onSubmit = jest.fn(async () => {})
  const onOpenChange = jest.fn()
  render(
    <CompanyLinkDialog open link={LINK} types={[FRANCHISE]} onOpenChange={onOpenChange} onSubmit={onSubmit} {...overrides} />,
  )
  return { onSubmit, onOpenChange }
}

describe('CompanyLinkDialog', () => {
  it('starts from the current type and direction and submits a flipped direction with Cmd/Ctrl+Enter', async () => {
    const { onSubmit, onOpenChange } = renderDialog()
    const dialog = await screen.findByTestId('company-link-edit-dialog')
    expect(dialog.textContent).toContain('Related Retail')
    const childOption = screen.getByTestId('company-link-edit-role-child')
    expect(childOption.getAttribute('data-state')).toBe('checked')
    fireEvent.click(screen.getByTestId('company-link-edit-role-parent'))
    fireEvent.keyDown(dialog, { key: 'Enter', metaKey: true })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(LINK, { linkTypeId: 'type-franchise', relatedRole: 'parent' }))
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
  })

  it('keeps the dialog open when the save fails', async () => {
    const onSubmit = jest.fn(async () => {
      throw new Error('conflict')
    })
    const { onOpenChange } = renderDialog({ onSubmit })
    const dialog = await screen.findByTestId('company-link-edit-dialog')
    fireEvent.keyDown(dialog, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
  })

  it('closes without saving on Escape', async () => {
    const { onSubmit, onOpenChange } = renderDialog()
    const dialog = await screen.findByTestId('company-link-edit-dialog')
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    expect(onSubmit).not.toHaveBeenCalled()
  })
})

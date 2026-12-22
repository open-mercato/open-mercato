/** @jest-environment jsdom */

import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { CompanyLinkDialog } from '../CompanyLinkDialog'
import type { CompanyLinkRow, CompanyLinkTypeOption } from '../companyLinkTypes'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ readApiResultOrThrow: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string, fallback?: string, params?: Record<string, unknown>) =>
    (typeof fallback === 'string' ? fallback : key).replace(/\{\{(\w+)\}\}/g, (match, name) => String(params?.[name] ?? match))
  return { useT: () => translate }
})

const PARTNER: CompanyLinkTypeOption = {
  id: 'type-partner',
  name: 'Partner',
  dependencyType: 'equal',
  parentLabel: null,
  childLabel: null,
  updatedAt: '2026-12-01T09:00:00.000Z',
  usageCount: 1,
}
const SUPPLIER: CompanyLinkTypeOption = { ...PARTNER, id: 'type-supplier', name: 'Supplier' }
const LINK = {
  id: 'link-1',
  updatedAt: '2026-12-01T10:00:00.000Z',
  role: 'peer',
  label: 'Partner',
  linkType: { id: 'type-partner', name: 'Partner', dependencyType: 'equal', parentLabel: null, childLabel: null },
  relatedCompany: { id: 'alpha', displayName: 'Alpha', deletedAt: null },
} as CompanyLinkRow

function renderDialog(overrides: Partial<React.ComponentProps<typeof CompanyLinkDialog>>) {
  const onSubmit = jest.fn(async () => ({ ok: true as const }))
  const onOpenChange = jest.fn()
  render(
    <CompanyLinkDialog
      open
      companyId="self"
      companyName="Self Co"
      organizationId="org-1"
      link={null}
      types={[PARTNER]}
      onOpenChange={onOpenChange}
      onSubmit={onSubmit}
      {...overrides}
    />,
  )
  return { onSubmit, onOpenChange }
}

beforeAll(() => {
  Element.prototype.scrollIntoView ??= jest.fn()
  Element.prototype.hasPointerCapture ??= jest.fn(() => false)
})

beforeEach(() => {
  jest.mocked(readApiResultOrThrow).mockResolvedValue({
    items: [
      { id: 'alpha', display_name: 'Alpha', organization_id: 'org-1' },
      { id: 'beta', display_name: 'Beta', organization_id: 'org-1' },
    ],
    totalPages: 1,
  })
})

describe('CompanyLinkDialog submit shortcut with an open picker', () => {
  it('chooses the highlighted company instead of saving the previous one', async () => {
    const { onSubmit } = renderDialog({})
    const picker = () => screen.getByRole('button', { name: /^(Company$|customers\.companies\.form\.parentCompany\.selectedAria)/ })
    fireEvent.click(picker())
    fireEvent.click(await screen.findByRole('option', { name: 'Alpha' }))
    expect(screen.getByTestId('company-link-summary')).toHaveTextContent('Alpha')

    fireEvent.click(picker())
    const beta = await screen.findByRole('option', { name: 'Beta' })
    fireEvent.pointerMove(beta)
    await waitFor(() => expect(beta).toHaveAttribute('data-selected', 'true'))
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Company' }), { key: 'Enter', metaKey: true })
    await waitFor(() => expect(screen.getByTestId('company-link-summary')).toHaveTextContent('Beta'))
    expect(onSubmit).not.toHaveBeenCalled()

    fireEvent.keyDown(screen.getByTestId('company-link-summary'), { key: 'Enter', metaKey: true })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ relatedCompany: { id: 'beta', displayName: 'Beta' } }), null)
  })

  it('keeps the edit dialog open when the shortcut chooses another type', async () => {
    const { onSubmit, onOpenChange } = renderDialog({ link: LINK, types: [PARTNER, SUPPLIER] })
    fireEvent.keyDown(screen.getByTestId('company-link-type'), { key: 'ArrowDown' })
    const supplier = await screen.findByRole('option', { name: 'Supplier' })
    fireEvent.keyDown(supplier, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(screen.getByTestId('company-link-type')).toHaveTextContent('Supplier'))
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(onSubmit).not.toHaveBeenCalled()
  })
})

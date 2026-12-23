/** @jest-environment jsdom */

import * as React from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import type { CrudFormProps } from '@open-mercato/ui/backend/CrudForm'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { updateCrud } from '@open-mercato/ui/backend/utils/crud'
import en from '../../../i18n/en.json'
import CompanyIdentifiersSection from '../CompanyIdentifiersSection'
import type { Identifier } from '../identifierRows'

type TableProps = {
  title?: React.ReactNode
  actions?: React.ReactNode
  extensionTableId?: string
  pagination: { page: number; totalIsCapped?: boolean; onPageChange: (page: number) => void }
  data: Identifier[]
  columns: Array<{ accessorKey: string; cell: (input: { row: { original: Identifier } }) => React.ReactNode }>
  rowActions?: (row: Identifier) => React.ReactNode
}

let form: CrudFormProps<Record<string, unknown>>
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ readApiResultOrThrow: jest.fn() }))
jest.mock('@open-mercato/ui/backend/utils/crud', () => ({ updateCrud: jest.fn() }))
jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: CrudFormProps<Record<string, unknown>>) => {
    form = props
    return <div data-testid="identifier-form" />
  },
}))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ data, columns, rowActions, pagination, title, actions, extensionTableId }: TableProps) => (
    <div>
      <div data-testid={extensionTableId}>{title}{actions}</div>
      {pagination.totalIsCapped && <button type="button" onClick={() => pagination.onPageChange(pagination.page + 1)}>Next capped page</button>}
      {data.map((original) => (
        <div key={original.id}>
          {columns.map(({ accessorKey, cell }) => <div key={accessorKey}>{cell({ row: { original } })}</div>)}
          {rowActions?.(original)}
        </div>
      ))}
    </div>
  ),
}))
jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: { items: Array<{ id: string; label: string; onSelect: () => void }> }) => (
    <div>{items.map((item) => <button key={item.id} type="button" onClick={item.onSelect}>{item.label}</button>)}</div>
  ),
}))

const companyId = 'c66596d2-1356-42f3-95fd-e00f81bc7e4f'
const identifier = {
  id: '9610a642-a34c-487c-9059-fec205a3da0a', companyEntityId: companyId,
  category: 'tax', type: 'eu_vat', country: 'PL', value: 'PL00123', rawValue: 'PL 001-23',
  isPrimary: true, verifiedAt: null, verificationSource: null, updatedAt: '2026-12-01T04:05:06.000Z',
}

function renderRow(changes: Record<string, unknown> = {}, totalIsCapped?: boolean, canManage = true) {
  jest.mocked(readApiResultOrThrow).mockResolvedValueOnce({ total: 1, totalIsCapped, items: [{ ...identifier, ...changes }] })
  return renderWithProviders(<CompanyIdentifiersSection
    companyId={companyId} canManage={canManage} companyBusy={false} refreshKey={0} onChange={jest.fn()} runGuardedMutation={jest.fn()}
  />, { dict: en })
}

describe('Company identifier projections', () => {
  it.each([true, false])('uses the table header for the count, scrolling hint and permitted actions (manage %s)', async (canManage) => {
    renderRow({}, false, canManage)
    const header = within(await screen.findByTestId('customers.company_identifiers.list'))
    expect(header.getByRole('heading', { name: 'Identifiers' })).toBeVisible()
    expect(header.getByText('1')).toBeVisible()
    expect(header.getByText(en['customers.identifiers.scrollColumns'])).toBeInTheDocument()
    expect(header.queryAllByRole('button', { name: 'Add identifier' })).toHaveLength(canManage ? 1 : 0)
  })

  it('keeps pages beyond a capped count accessible', async () => {
    renderRow({}, true)
    const nextPage = await screen.findByRole('button', { name: 'Next capped page' })
    expect(screen.queryByText('1')).not.toBeInTheDocument()
    jest.mocked(readApiResultOrThrow).mockResolvedValueOnce({
      total: 1, totalIsCapped: true, items: [{ ...identifier, rawValue: 'PL 001-24' }],
    })
    fireEvent.click(nextPage)
    expect(await screen.findByText('PL 001-24')).toBeVisible()
  })

  it.each([
    { verifiedAt: undefined },
    { verificationSource: undefined },
    { verifiedAt: identifier.updatedAt, verificationSource: undefined },
    { verifiedAt: identifier.updatedAt, verificationSource: '••••' },
    { verifiedAt: '••••', verificationSource: 'registry' },
    { verifiedAt: 'invalid', verificationSource: 'registry' },
    { verifiedAt: identifier.updatedAt, verificationSource: 'registry', _access: { fields: { verified_at: 'masked' } } },
    { _access: { fields: { verificationSource: 'hidden' } } },
  ])('shows a neutral value for incomplete verification %# without losing the row', async (changes) => {
    const { container } = renderRow(changes)
    expect(await screen.findByText(identifier.rawValue)).toBeVisible()
    expect(screen.getByText(en['customers.widgets.common.unknown'])).toBeVisible()
    expect(screen.queryByText(en['customers.identifiers.unverified'])).not.toBeInTheDocument()
    expect(screen.queryByText('registry')).not.toBeInTheDocument()
    expect(container.querySelector('time')).toBeNull()
    expect(screen.getByRole('button', { name: 'Edit identifier' })).toBeVisible()
  })

  it('shows the visible verification source and a valid localized timestamp', async () => {
    const { container } = renderRow({ verifiedAt: identifier.updatedAt, verificationSource: 'registry' })
    expect(await screen.findByText('registry')).toBeVisible()
    expect(container.querySelector('time')).toHaveAttribute('datetime', identifier.updatedAt)
  })

  it.each([
    { country: undefined }, { category: '••••' }, { type: undefined }, { rawValue: undefined },
    { isPrimary: '••••' }, { updatedAt: '••••' }, { _access: { fields: { raw_value: 'masked' } } },
    { _access: { fields: { category: 'read_only' } } }, { _access: { canEdit: false } },
  ])('keeps projected rows visible and withholds unsafe actions %#', async (changes) => {
    renderRow(changes)
    expect(await screen.findByText(en['customers.identifiers.unverified'])).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Edit identifier' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete identifier' })).not.toBeInTheDocument()
  })

  it('opens a modal immediately and cancels while the editor is still loading', async () => {
    renderRow()
    const opener = await screen.findByRole('button', { name: 'Add identifier' })
    fireEvent.click(opener)
    const dialog = screen.getByRole('dialog', { name: 'Add identifier' })
    expect(within(dialog).queryByTestId('identifier-form')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete identifier' })).not.toBeInTheDocument()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(opener).toHaveFocus())
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByTestId('identifier-form')).not.toBeInTheDocument()
  })

  it('ignores callbacks from a dismissed editor when a save guard resolves later', async () => {
    jest.mocked(updateCrud).mockClear()
    renderRow()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit identifier' }))
    const dialog = await screen.findByRole('dialog')
    await screen.findByTestId('identifier-form')
    const previous = form
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Add identifier' }))
    await act(async () => {
      await expect(previous.onSubmit?.(previous.initialValues!)).rejects.toMatchObject({ message: en['customers.identifiers.errors.canceled'] })
      await previous.onSubmitSuccess?.(previous.initialValues!, undefined)
    })
    expect(updateCrud).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Add identifier' })).toBeVisible()
  })

  it('keeps the original child version and entered value in an editable form', async () => {
    renderRow()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit identifier' }))
    await screen.findByTestId('identifier-form')
    await waitFor(() => expect(form.initialValues).toMatchObject({
      id: identifier.id, updatedAt: identifier.updatedAt, identifier: { value: identifier.rawValue },
    }))
    const draft = { category: identifier.category, type: identifier.type, country: identifier.country, value: 'PL 001-24' }
    await act(async () => { await form.onSubmit?.({ identifier: draft }) })
    expect(updateCrud).toHaveBeenCalledWith('customers/company-identifiers', { id: identifier.id, ...draft }, expect.anything())
  })

  it.each([undefined, identifier.id])('rejects a missing or mismatched owner %s', async (companyEntityId) => {
    renderRow({ companyEntityId })
    expect(await screen.findByText(en['customers.identifiers.loadError'])).toBeVisible()
    expect(screen.queryByText(identifier.rawValue)).not.toBeInTheDocument()
  })
})

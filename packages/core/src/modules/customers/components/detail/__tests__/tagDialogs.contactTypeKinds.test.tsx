/** @jest-environment jsdom */
import * as React from 'react'
import { screen, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import type { DictionaryTableTranslations } from '@open-mercato/core/modules/dictionaries/components/DictionaryTable'
import DictionarySettings from '../../DictionarySettings'
import { EntityTagsDialog } from '../EntityTagsDialog'
import { ManageTagsDialog } from '../ManageTagsDialog'

const apiCall = jest.fn()
const readApiResultOrThrow = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCall(...args),
  apiCallOrThrow: jest.fn(),
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrow(...args),
}))
jest.mock('@open-mercato/core/modules/dictionaries/components/DictionaryTable', () => ({
  DictionaryTable: ({ entries, loading, translations }: {
    entries: { label: string }[]; loading: boolean; translations: DictionaryTableTranslations
  }) => loading ? null : <p>{entries.length ? entries.map(({ label }) => label).join(', ') : translations.emptyLabel}</p>,
}))
jest.mock('../../ActivityTypeEditor', () => ({ ActivityTypeEditor: () => null }))

const reserved = [
  'person_contact_types', 'company_contact_types', 'contact_points.person_type', 'contact_points.company_type',
]
const settings = [...reserved, 'visible-category', 'hidden-category'].map((kind, sortOrder) => ({
  kind, sortOrder, selectionMode: 'multi', visibleInTags: kind !== 'hidden-category',
}))
const dictionaryPath = '/api/customers/dictionaries/'

beforeEach(() => {
  jest.clearAllMocks()
  const response = (url: string) => ({ items: url.startsWith(dictionaryPath + 'kind-settings') ? settings : [] })
  apiCall.mockImplementation(async (url: string) => ({ ok: true, result: response(url) }))
  readApiResultOrThrow.mockImplementation(async (url: string) => response(url))
})

describe('contact type kind settings in tag dialogs', () => {
  it.each(['person', 'company'] as const)('excludes the reserved categories while preserving visibleInTags for a %s', async (entityType) => {
    renderWithProviders(<EntityTagsDialog open onClose={jest.fn()} entityType={entityType}
      entityId="record" entityOrganizationId="organization" entityData={{}} />)
    expect(await screen.findByRole('button', { name: /Visible Category/ })).toBeInTheDocument()
    expect(screen.queryByText('Hidden Category')).not.toBeInTheDocument()
    expect(screen.queryAllByRole('button', { name: /Contact (Types|Points)/i })).toHaveLength(0)
    const requested = jest.mocked(apiCall).mock.calls.map(([url]) => String(url))
    for (const kind of [...reserved, 'hidden-category']) {
      expect(requested.filter((url) => url.includes(dictionaryPath + kind))).toEqual([])
    }
  })

  it('excludes the reserved categories from management while retaining other hidden categories', async () => {
    renderWithProviders(<ManageTagsDialog open onClose={jest.fn()} />)
    expect(await screen.findByText('Hidden Category')).toBeInTheDocument()
    expect(screen.getByText('Visible Category')).toBeInTheDocument()
    expect(screen.queryAllByRole('button', { name: /Contact (Types|Points)/i })).toHaveLength(0)
    for (const kind of reserved) {
      expect(readApiResultOrThrow).not.toHaveBeenCalledWith(expect.stringContaining(dictionaryPath + kind), expect.anything())
    }
  })
})

describe('contact type sections in dictionary settings', () => {
  it.each([
    ['person_contact_types', 'Person contact types', 'Company contact types'],
    ['company_contact_types', 'Company contact types', 'Person contact types'],
  ])('shows the virtual-default hint only in the empty section when %s inherits a type', async (populatedKind, populatedTitle, emptyTitle) => {
    readApiResultOrThrow.mockImplementation(async (url: string) => ({
      items: url === dictionaryPath + populatedKind + '?labels=base'
        ? [{ id: 'entry', value: 'support', label: 'Support', isInherited: true }]
        : [],
    }))
    renderWithProviders(<DictionarySettings />)
    const populated = screen.getByRole('heading', { name: populatedTitle }).closest('section')!
    const empty = screen.getByRole('heading', { name: emptyTitle }).closest('section')!
    const hint = 'Built-in types are used while this list is empty. Adding a type saves them to this organization.'
    expect(await within(populated).findByText('Support')).toBeInTheDocument()
    expect(within(populated).queryByText(hint)).not.toBeInTheDocument()
    expect(await within(empty).findByText(hint)).toBeInTheDocument()
    expect(screen.getAllByText(hint)).toHaveLength(1)
  })
})

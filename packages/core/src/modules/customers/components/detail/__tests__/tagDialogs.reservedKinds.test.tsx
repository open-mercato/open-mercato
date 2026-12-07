/** @jest-environment jsdom */
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCallOrThrow, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import DictionarySettings from '../../DictionarySettings'
import { EntityTagsDialog } from '../EntityTagsDialog'
import { ManageTagsDialog } from '../ManageTagsDialog'

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (url: string) => Promise.resolve({ ok: true, result: mockDictionaryResponse(url) }),
  readApiResultOrThrow: jest.fn((url: string) => Promise.resolve(mockDictionaryResponse(url))),
  apiCallOrThrow: jest.fn(),
}))
jest.mock('@open-mercato/core/modules/dictionaries/components/DictionaryTable', () => ({ DictionaryTable: () => null }))
jest.mock('../../ActivityTypeEditor', () => ({ ActivityTypeEditor: () => null }))

function mockDictionaryResponse(url: string) {
  const kinds = ['company_relationship_type', 'company-relationship-types', 'relationship-types']
  return {
    items: url.startsWith('/api/customers/dictionaries/kind-settings')
      ? kinds.map((kind, sortOrder) => ({ kind, sortOrder, selectionMode: 'multi', visibleInTags: true }))
      : [],
  }
}

async function expectOnlyCustomRelationshipCategory() {
  expect(await screen.findByRole('button', { name: /^Relationship Types\b/ })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /^Company Relationship Types?\b/ })).not.toBeInTheDocument()
}

describe('company type dictionary reservation', () => {
  it('exposes the reserved dictionary in company settings', async () => {
    const title = 'Unternehmenstypen'
    renderWithProviders(<DictionarySettings />, {
      dict: { 'customers.config.dictionaries.sections.relationshipTypes.title': title },
    })
    expect(await screen.findByRole('heading', { name: title })).toBeVisible()
    expect(readApiResultOrThrow).toHaveBeenCalledWith(
      '/api/customers/dictionaries/company-relationship-types?labels=base', undefined, expect.anything(),
    )
  })

  it('hides the stored and route kinds from Edit tags while keeping the tenant category', async () => {
    renderWithProviders(
      <EntityTagsDialog
        open
        onClose={jest.fn()}
        entityType="company"
        entityId="company-1"
        entityOrganizationId="org-1"
        entityData={{}}
      />,
    )
    await expectOnlyCustomRelationshipCategory()
  })

  it('hides the stored and route kinds from Manage tags while keeping the tenant category', async () => {
    renderWithProviders(<ManageTagsDialog open onClose={jest.fn()} />)
    await expectOnlyCustomRelationshipCategory()
  })

  it('reports the translated error before writing a reserved category slug', async () => {
    const message = 'Choose a different category name.'
    renderWithProviders(<ManageTagsDialog open onClose={jest.fn()} />, {
      dict: { 'customers.companies.relationshipTypes.errors.reservedCategory': message },
    })
    await screen.findByRole('button', { name: /^Relationship Types\b/ })
    fireEvent.click(screen.getByRole('button', { name: 'New category' }))
    fireEvent.change(screen.getByPlaceholderText('Category name...'), {
      target: { value: ' Company Relationship Types ' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Create category' }))

    expect(flash).toHaveBeenCalledWith(message, 'error')
    expect(apiCallOrThrow).not.toHaveBeenCalled()
  })
})

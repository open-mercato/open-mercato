/** @jest-environment jsdom */
import { screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import DictionarySettings from '../../DictionarySettings'
import { isReservedTagCategoryKind } from '../../../lib/reservedTagCategoryKinds'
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

jest.mock('../../../lib/reservedTagCategoryKinds', () => ({
  isReservedTagCategoryKind: jest.fn(jest.requireActual('../../../lib/reservedTagCategoryKinds').isReservedTagCategoryKind),
}))

function mockDictionaryResponse(url: string) {
  const kinds = ['company_relationship_type', 'company_relationship_types', 'company-relationship-types', 'relationship-types', 'deal_type', 'deal_types', 'deal-types']
  return {
    items: url.startsWith('/api/customers/dictionaries/kind-settings')
      ? kinds.map((kind, sortOrder) => ({ kind, sortOrder, selectionMode: 'multi', visibleInTags: true }))
      : [],
  }
}

async function expectOnlyTenantCategories() {
  expect(await screen.findByRole('button', { name: /^Relationship Types\b/ })).toBeInTheDocument()
  expect(screen.getAllByRole('button', { name: /^Company Relationship Types\b/ })).toHaveLength(1)
  expect(screen.queryByRole('button', { name: /^Company Relationship Type\b/ })).not.toBeInTheDocument()
}

describe('company type dictionary reservation', () => {
  it('exposes the reserved dictionary in company settings', async () => {
    const title = 'Unternehmenstypen'
    renderWithProviders(<DictionarySettings />, {
      dict: { 'customers.config.dictionaries.sections.relationshipTypes.title': title },
    })
    expect(await screen.findByRole('heading', { name: title })).toBeVisible()
    expect(readApiResultOrThrow).toHaveBeenCalledWith(
      '/api/customers/dictionaries/company_relationship_types?labels=base', undefined, expect.anything(),
    )
  })

  it('hides the stored and route kinds from Edit tags while keeping tenant categories, including the legacy company-relationship-types slug', async () => {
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
    await expectOnlyTenantCategories()
  })

  it('hides the stored and route kinds from Manage tags while keeping tenant categories, including the legacy company-relationship-types slug', async () => {
    renderWithProviders(<ManageTagsDialog open onClose={jest.fn()} />)
    await expectOnlyTenantCategories()
  })
})

beforeEach(() => { jest.clearAllMocks() })

it.each([
  ['Manage tags', <ManageTagsDialog key="manage" open onClose={jest.fn()} />],
  ['Edit tags', <EntityTagsDialog key="edit" open onClose={jest.fn()} entityType="company" entityId="company" entityOrganizationId="org" entityData={{}} />],
] as const)('keeps only the hyphenated custom deal-types category in %s', async (_title, dialog) => {
  renderWithProviders(dialog)
  expect(await screen.findAllByRole('button', { name: /^Deal Types\b/ })).toHaveLength(1)
  expect(screen.queryByRole('button', { name: /^Deal Type\b/ })).toBeNull()
  expect(isReservedTagCategoryKind).toHaveBeenCalledWith('deal_type')
  expect(isReservedTagCategoryKind).toHaveBeenCalledWith('deal_types')
})

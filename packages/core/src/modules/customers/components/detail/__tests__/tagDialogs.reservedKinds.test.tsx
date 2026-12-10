/** @jest-environment jsdom */
import { screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { isReservedTagCategoryKind } from '../../../lib/reservedTagCategoryKinds'
import { EntityTagsDialog } from '../EntityTagsDialog'
import { ManageTagsDialog } from '../ManageTagsDialog'

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (url: string) => Promise.resolve({ ok: true, result: mockDictionaryResponse(url) }),
  readApiResultOrThrow: (url: string) => Promise.resolve(mockDictionaryResponse(url)),
  apiCallOrThrow: jest.fn(),
}))
jest.mock('../../../lib/reservedTagCategoryKinds', () => ({
  isReservedTagCategoryKind: jest.fn(jest.requireActual('../../../lib/reservedTagCategoryKinds').isReservedTagCategoryKind),
}))

function mockDictionaryResponse(url: string) {
  return {
    items: url.startsWith('/api/customers/dictionaries/kind-settings')
      ? ['deal_type', 'deal_types', 'deal-types'].map((kind, sortOrder) => ({
        kind, sortOrder, selectionMode: 'multi', visibleInTags: true,
      }))
      : [],
  }
}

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

import { getCategoryLanding, getProductList } from '../api'
import { EMPTY_LISTING, parseListingState } from '../listing'
import { loadCategoryListing, loadProductListing } from '../load-listing'
import { buildProductList } from '@/test-support/fixtures'

jest.mock('../api', () => ({ getCategoryLanding: jest.fn(), getProductList: jest.fn() }))

beforeEach(() => jest.clearAllMocks())

test('loads one bounded actual API page beyond the former forty-page limit', async () => {
  const page = buildProductList({ page: 41, totalPages: 43 })
  jest.mocked(getProductList).mockResolvedValue(page)
  const state = parseListingState({ page: '41' })
  expect(state.page).toBe(41)
  expect(await loadProductListing(state)).toBe(page)
  expect(getProductList).toHaveBeenCalledTimes(1)
  const query = jest.mocked(getProductList).mock.calls[0][0]
  expect(query.get('page')).toBe('41')
  expect(query.get('pageSize')).toBe('24')
})

test('keeps category pagination and empty-page continuation metadata from the API', async () => {
  const result = { category: {} as never, products: buildProductList({ items: [], page: 2, totalPages: 3 }), effectiveLocale: 'en' }
  jest.mocked(getCategoryLanding).mockResolvedValue(result)
  expect(await loadCategoryListing('coffee', { ...EMPTY_LISTING, page: 2 })).toBe(result)
  expect(getCategoryLanding).toHaveBeenCalledTimes(1)
  expect(getProductList).not.toHaveBeenCalled()
  const query = jest.mocked(getCategoryLanding).mock.calls[0][1]
  expect(query.get('page')).toBe('2')
  expect(query.get('pageSize')).toBe('24')
})

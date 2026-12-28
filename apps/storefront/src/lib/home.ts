import { cache } from 'react'
import { getCategoryTree, getProductList } from './api'
import { GRID_COLUMNS, NEWEST_ROWS, composeHome, type HomeContent } from './home-content'
import { EMPTY_LISTING, toApiQuery } from './listing'
import type { StorefrontProductListItem } from './types'

const HERO_CANDIDATES = 4
const CATEGORY_SECTIONS = 3
const CATEGORY_CANDIDATES = 12

function listProducts(sort: 'featured' | 'newest', pageSize: number, categorySlug: string | null = null): Promise<StorefrontProductListItem[]> {
  const query = toApiQuery({ ...EMPTY_LISTING, sort }, 1, pageSize)
  if (categorySlug) query.set('categorySlug', categorySlug)
  return getProductList(query).then((list) => list.items, () => [])
}

export const loadHome = cache(async (): Promise<HomeContent> => {
  const tree = await getCategoryTree().then((result) => result.tree, () => [])
  const nodes = tree.filter((node) => node.slug).slice(0, CATEGORY_SECTIONS)
  const [featured, newest, ...categoryProducts] = await Promise.all([
    listProducts('featured', HERO_CANDIDATES),
    listProducts('newest', GRID_COLUMNS * NEWEST_ROWS + 1),
    ...nodes.map((node) => listProducts('featured', CATEGORY_CANDIDATES, node.slug)),
  ])
  return composeHome(featured, newest, nodes.map((node, index) => ({ node, products: categoryProducts[index] })))
})

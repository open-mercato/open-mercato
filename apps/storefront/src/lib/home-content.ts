import type { StorefrontCategoryNode, StorefrontProductListItem } from './types'

export const GRID_COLUMNS = 4
export const NEWEST_ROWS = 2

export type HomeSection = { id: string; title: string; href: string; products: StorefrontProductListItem[] }

export type HomeContent = {
  hero: StorefrontProductListItem | null
  newest: StorefrontProductListItem[]
  sections: HomeSection[]
}

/** The hero needs a photo; a product without one cannot carry it. */
export function pickHero(items: StorefrontProductListItem[]): StorefrontProductListItem | null {
  return items.find((item) => item.defaultMediaUrl) ?? null
}

/** Whole rows only, so the edge-to-edge grid never ends on a ragged row; fewer than one row is shown as is. */
export function fitRows(items: StorefrontProductListItem[], maxRows: number): StorefrontProductListItem[] {
  if (items.length < GRID_COLUMNS) return items
  const rows = Math.min(maxRows, Math.floor(items.length / GRID_COLUMNS))
  return items.slice(0, rows * GRID_COLUMNS)
}

/** Each product appears once on the page: the hero is left out of the grids and a grid never repeats an earlier one. */
export function composeHome(
  featured: StorefrontProductListItem[],
  newest: StorefrontProductListItem[],
  categories: Array<{ node: StorefrontCategoryNode; products: StorefrontProductListItem[] }>,
): HomeContent {
  const hero = pickHero(featured)
  const seen = new Set<string>(hero ? [hero.id] : [])
  const takeUnseen = (items: StorefrontProductListItem[], maxRows: number) => {
    const picked = fitRows(items.filter((item) => !seen.has(item.id)), maxRows)
    picked.forEach((item) => seen.add(item.id))
    return picked
  }
  const newestProducts = takeUnseen(newest, NEWEST_ROWS)
  const sections: HomeSection[] = []
  for (const { node, products } of categories) {
    const unseen = products.filter((item) => !seen.has(item.id))
    if (unseen.length < GRID_COLUMNS || !node.slug) continue
    sections.push({ id: node.id, title: node.name, href: `/categories/${encodeURIComponent(node.slug)}`, products: takeUnseen(unseen, 1) })
  }
  return { hero, newest: newestProducts, sections }
}

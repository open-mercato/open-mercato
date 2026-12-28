import { composeHome, fitRows, pickHero } from '@/lib/home-content'
import type { StorefrontCategoryNode } from '@/lib/types'
import { buildProduct } from '@/test-support/fixtures'

function products(prefix: string, count: number) {
  return Array.from({ length: count }, (_, index) => buildProduct({ id: `${prefix}-${index}`, handle: `${prefix}-${index}` }))
}

function node(id: string, slug: string | null = id): StorefrontCategoryNode {
  return { id, name: id, slug, description: null, depth: 0, parentId: null, productCount: null, hasChildren: false, children: [] }
}

describe('home content', () => {
  it('gives the hero to the first product that has a photo', () => {
    const [first, second] = products('p', 2)
    expect(pickHero([{ ...first, defaultMediaUrl: null }, second])).toBe(second)
    expect(pickHero([{ ...first, defaultMediaUrl: null }])).toBeNull()
  })

  it('keeps whole rows of four and leaves a shorter list alone', () => {
    expect(fitRows(products('p', 9), 2)).toHaveLength(8)
    expect(fitRows(products('p', 7), 2)).toHaveLength(4)
    expect(fitRows(products('p', 3), 2)).toHaveLength(3)
  })

  it('shows every product once across the hero and the grids', () => {
    const newest = products('n', 9)
    const coffee = [newest[0], newest[8], ...products('c', 4)]
    const home = composeHome([newest[0]], newest, [{ node: node('coffee'), products: coffee }])
    expect(home.hero?.id).toBe('n-0')
    expect(home.newest.map((product) => product.id)).toEqual(['n-1', 'n-2', 'n-3', 'n-4', 'n-5', 'n-6', 'n-7', 'n-8'])
    expect(home.sections).toHaveLength(1)
    expect(home.sections[0]).toMatchObject({ title: 'coffee', href: '/categories/coffee' })
    expect(home.sections[0].products.map((product) => product.id)).toEqual(['c-0', 'c-1', 'c-2', 'c-3'])
  })

  it('drops a category that cannot fill a row or has no page', () => {
    const home = composeHome([], [], [
      { node: node('tea'), products: products('t', 3) },
      { node: node('gear', null), products: products('g', 4) },
    ])
    expect(home.hero).toBeNull()
    expect(home.sections).toEqual([])
  })
})

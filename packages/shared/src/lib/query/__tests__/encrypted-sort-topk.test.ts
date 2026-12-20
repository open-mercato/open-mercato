import { selectSortedPage, shouldUseTopK, sortRowsInMemory } from '../encrypted-sort'
import { SortDir, type Sort } from '../types'

function seededRandom(seed: number) {
  let state = seed
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return state / 2_147_483_648
  }
}

function buildRows(count: number, seed: number) {
  const random = seededRandom(seed)
  const names = ['Ala', 'ala', 'Ąda', 'Bob', 'bob', 'Zoe', 'item 2', 'item 10', '', 'Émile']
  return Array.from({ length: count }, (_, index) => {
    const roll = random()
    return {
      id: `id-${String(Math.floor(random() * 1_000_000)).padStart(7, '0')}-${index}`,
      display_name: roll < 0.08 ? null : roll < 0.12 ? undefined : names[Math.floor(random() * names.length)],
      score: random() < 0.1 ? null : Math.floor(random() * 5),
    }
  })
}

const sortSets: Sort[][] = [
  [{ field: 'displayName', dir: SortDir.Asc }],
  [{ field: 'display_name', dir: SortDir.Desc }],
  [{ field: 'score', dir: SortDir.Desc }, { field: 'displayName', dir: SortDir.Asc }],
  [{ field: 'missing', dir: SortDir.Asc, fallbackFields: ['display_name'] }],
]

describe('selectSortedPage', () => {
  it.each(sortSets.map((sorts, index) => [index, sorts] as const))('matches the full sort page by page (sort set %i)', (_index, sorts) => {
    const rows = buildRows(2_003, 7 + _index)
    const full = sortRowsInMemory(rows, sorts)
    for (const pageSize of [1, 20, 50]) {
      const lastPage = Math.ceil(rows.length / pageSize)
      for (const page of [1, 2, 3, Math.floor(lastPage / 2), lastPage - 1, lastPage, lastPage + 1]) {
        const expected = full.slice((page - 1) * pageSize, page * pageSize)
        expect(selectSortedPage(rows, sorts, page, pageSize)).toEqual(expected)
      }
    }
  })

  it('uses the heap only for small limits against the candidate set', () => {
    expect(shouldUseTopK(20, 75_000)).toBe(true)
    expect(shouldUseTopK(18_750, 75_000)).toBe(true)
    expect(shouldUseTopK(18_751, 75_000)).toBe(false)
    expect(shouldUseTopK(25, 100)).toBe(true)
    expect(shouldUseTopK(26, 100)).toBe(false)
    expect(shouldUseTopK(0, 100)).toBe(false)
  })

  it('returns identical pages across repeated calls and breaks ties by id', () => {
    const rows = Array.from({ length: 500 }, (_, index) => ({ id: `id-${String(499 - index).padStart(3, '0')}`, display_name: 'same' }))
    const sorts: Sort[] = [{ field: 'displayName', dir: SortDir.Desc }]
    const first = selectSortedPage(rows, sorts, 2, 20)
    expect(selectSortedPage(rows, sorts, 2, 20)).toEqual(first)
    expect(first.map((row) => row.id)).toEqual(Array.from({ length: 20 }, (_, index) => `id-${String(20 + index).padStart(3, '0')}`))
  })

  it('returns an empty page for empty input, non-positive page/pageSize, or pages past the end', () => {
    const sample = buildRows(10, 3)
    expect(selectSortedPage([], sortSets[0], 1, 20)).toEqual([])
    expect(selectSortedPage(sample, sortSets[0], 5, 20)).toEqual([])
    expect(selectSortedPage(sample, sortSets[0], 0, 20)).toEqual([])
    expect(selectSortedPage(sample, sortSets[0], -1, 20)).toEqual([])
    expect(selectSortedPage(sample, sortSets[0], 1, 0)).toEqual([])
    expect(selectSortedPage(sample, sortSets[0], 1, -5)).toEqual([])
  })

  it('returns every row in order for an unbounded first page', () => {
    const sample = buildRows(50, 3)
    expect(selectSortedPage(sample, sortSets[0], 1, Infinity)).toEqual(sortRowsInMemory(sample, sortSets[0]))
  })

  it('keeps the full-sort order when the numeric collator ranks two distinct UUID v4 ids equal', () => {
    const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true })
    const uuidA = '7c01a100-0000-4000-8000-000000000000'
    const uuidB = '7c1a0100-0000-4000-8000-000000000000'
    expect(uuidA).not.toBe(uuidB)
    expect(uuidA < uuidB).toBe(true)
    expect(collator.compare(uuidA, uuidB)).toBe(0)

    const tiedIds = [
      uuidA,
      uuidB,
      '7c001a10-0000-4000-8000-000000000000',
      '7c1a0010-0000-4000-8000-000000000000',
    ]
    const rows = Array.from({ length: 600 }, (_, index) => ({
      id: index % 3 === 0 ? tiedIds[index % tiedIds.length] : `id-${String(index).padStart(4, '0')}`,
      display_name: index % 3 === 0 ? 'Same' : `Name ${index % 17}`,
      marker: index,
    }))
    for (const sorts of [[{ field: 'displayName', dir: SortDir.Asc }], [{ field: 'displayName', dir: SortDir.Desc }]] as Sort[][]) {
      const full = sortRowsInMemory(rows, sorts)
      for (let page = 1; page <= 7; page += 1) {
        expect(shouldUseTopK(page * 20, rows.length)).toBe(true)
        expect(selectSortedPage(rows, sorts, page, 20)).toEqual(full.slice((page - 1) * 20, page * 20))
      }
    }
  })

  it('matches the full sort on 2,000 seeded random cases (property)', () => {
    const random = seededRandom(11_486)
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)]
    const names = ['a', 'A', 'á', 'b', 'item 2', 'item 10', 'Zed', '', null, undefined]
    const idStems = ['7c01a1', '7c1a01', '00ff', 'ff', '0x10', 'x010']
    const allSorts: Sort[][] = [
      [{ field: 'display_name', dir: SortDir.Asc }],
      [{ field: 'displayName', dir: SortDir.Desc }],
      [{ field: 'score', dir: SortDir.Asc }, { field: 'display_name', dir: SortDir.Desc }],
      [{ field: 'missing', dir: SortDir.Desc, fallbackFields: ['display_name'] }],
    ]
    for (let caseIndex = 0; caseIndex < 2_000; caseIndex += 1) {
      const count = 1 + Math.floor(random() * 600)
      const rows = Array.from({ length: count }, (_, index) => ({
        id: random() < 0.3 ? `${pick(idStems)}-${Math.floor(random() * 3)}` : `id-${index}`,
        display_name: pick(names),
        score: random() < 0.15 ? null : Math.floor(random() * 4),
      }))
      const sorts = pick(allSorts)
      const pageSize = 1 + Math.floor(random() * 50)
      const page = 1 + Math.floor(random() * (Math.ceil(count / pageSize) + 1))
      const expected = sortRowsInMemory(rows, sorts).slice((page - 1) * pageSize, page * pageSize)
      expect(selectSortedPage(rows, sorts, page, pageSize)).toEqual(expected)
    }
  })
})

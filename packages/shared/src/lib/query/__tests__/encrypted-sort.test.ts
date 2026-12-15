import { sortRowsInMemory } from '../encrypted-sort'
import { SortDir, type Sort } from '../types'

type Row = Record<string, unknown>

const ids = (rows: readonly Row[], sorts: readonly Sort[]) => sortRowsInMemory(rows, sorts).map((row) => row.id)

const asc = (field: string): Sort => ({ field, dir: SortDir.Asc })
const desc = (field: string): Sort => ({ field, dir: SortDir.Desc })

const toRows = (values: readonly unknown[]): Row[] =>
  values.map((value, index) => ({ id: String(index + 1), value }))

describe('sortRowsInMemory ordering', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  test('places null and undefined last ascending and first descending, tiebroken by id ascending', () => {
    const rows: Row[] = [
      { id: '4', value: null },
      { id: '2', value: 'b' },
      { id: '3' },
      { id: '1', value: 'a' },
    ]

    expect(ids(rows, [asc('value')])).toEqual(['1', '2', '3', '4'])
    expect(ids(rows, [desc('value')])).toEqual(['3', '4', '2', '1'])
  })

  test('collates numbers inside strings numerically', () => {
    const rows = toRows(['item 10', 'item 2', 'item 1'])

    expect(ids(rows, [asc('value')])).toEqual(['3', '2', '1'])
    expect(ids(rows, [desc('value')])).toEqual(['1', '2', '3'])
  })

  test('folds case and accents and falls back to the id tiebreak in both directions', () => {
    const rows: Row[] = [
      { id: '3', value: 'ÉCLAIR' },
      { id: '4', value: 'zeta' },
      { id: '1', value: 'eclair' },
      { id: '2', value: 'Éclair' },
    ]

    expect(ids(rows, [asc('value')])).toEqual(['1', '2', '3', '4'])
    expect(ids(rows, [desc('value')])).toEqual(['4', '1', '2', '3'])
  })

  test('compares dates, numbers and booleans by value', () => {
    expect(ids(toRows([new Date('2020-01-01'), new Date('1999-01-01')]), [asc('value')])).toEqual(['2', '1'])
    expect(ids(toRows([1.5, -3, 1.25]), [asc('value')])).toEqual(['2', '3', '1'])
    expect(ids(toRows([true, false]), [asc('value')])).toEqual(['2', '1'])
  })

  test('compares mixed types through their string form', () => {
    const rows = toRows(['10', 9, 'abc', true, null])

    expect(ids(rows, [asc('value')])).toEqual(['2', '1', '3', '4', '5'])
  })

  test('applies later sorts to ties of earlier ones and reads snake, camel and fallback names', () => {
    const rows: Row[] = [
      { id: '1', displayName: 'Acme', created_at: 2 },
      { id: '2', display_name: 'acme', createdAt: 3 },
      { id: '3', display_name: null, legal_name: 'Aaa', created_at: 1 },
    ]
    const sorts: Sort[] = [{ field: 'display_name', fallbackFields: ['legalName'] }, desc('created_at')]

    expect(ids(rows, sorts)).toEqual(['3', '2', '1'])
  })

  test('keeps page boundaries stable across a tie that spans two pages', () => {
    const rows: Row[] = ['5', '3', '1', '4', '2'].map((id) => ({ id, value: id === '1' ? 'a' : 'B' }))
    const ordered = ids(rows, [asc('value')])

    expect([ordered.slice(0, 2), ordered.slice(2, 4), ordered.slice(4)]).toEqual([['1', '2'], ['3', '4'], ['5']])
  })

  test('returns the same row objects in a new array without mutating the input', () => {
    const rows = toRows(['b', 'a'])
    const original = [...rows]
    const sorted = sortRowsInMemory(rows, [asc('value')])

    expect(rows).toEqual(original)
    expect(sorted).not.toBe(rows)
    expect(sorted[0]).toBe(original[1])
    expect(Object.keys(sorted[0])).toEqual(['id', 'value'])
  })

  test('builds one collator per call and never collates through localeCompare', () => {
    const collatorSpy = jest.spyOn(Intl, 'Collator')
    const localeCompareSpy = jest.spyOn(String.prototype, 'localeCompare')

    sortRowsInMemory(toRows(['d', 'b', 'c', 'a']), [asc('value')])

    expect(collatorSpy).toHaveBeenCalledTimes(1)
    expect(collatorSpy).toHaveBeenCalledWith(undefined, { sensitivity: 'base', numeric: true })
    expect(localeCompareSpy).not.toHaveBeenCalled()
  })

  test('reads each sort key and id once per row', () => {
    let reads = 0
    const rows: Row[] = ['d', 'b', 'c', 'a', 'e'].map((value, index) => ({
      get id() {
        reads += 1
        return String(index)
      },
      get value() {
        reads += 1
        return value
      },
    }))

    sortRowsInMemory(rows, [asc('value')])

    expect(reads).toBe(rows.length * 2)
  })
})

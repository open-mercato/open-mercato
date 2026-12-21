import { BREAKDOWN_REMAINDER_KEY, fitBreakdownRows } from '../fitBreakdownRows'

const rows = [5, 40, 10, 25, 20].map((value, index) => ({ key: `k${index}`, label: `Group ${index}`, value }))

describe('fitBreakdownRows', () => {
  it('keeps every group, largest first, when they fit', () => {
    const fitted = fitBreakdownRows(rows, 7, { additive: true, remainderLabel: 'Other' })
    expect(fitted.rows.map((row) => row.value)).toEqual([40, 25, 20, 10, 5])
    expect(fitted.hidden).toBe(0)
  })

  it('sums the groups that do not fit into a remainder row, so the total stays the same', () => {
    const fitted = fitBreakdownRows(rows, 3, { additive: true, remainderLabel: 'Other' })
    expect(fitted.rows).toEqual([
      { key: 'k1', label: 'Group 1', value: 40 },
      { key: 'k3', label: 'Group 3', value: 25 },
      { key: BREAKDOWN_REMAINDER_KEY, label: 'Other', value: 35 },
    ])
    expect(fitted.hidden).toBe(0)
  })

  it('only counts the extra groups when the values cannot be summed', () => {
    const fitted = fitBreakdownRows(rows, 3, { additive: false, remainderLabel: 'Other' })
    expect(fitted.rows.map((row) => row.value)).toEqual([40, 25])
    expect(fitted.hidden).toBe(3)
  })

  it('includes groups beyond the server cap in the panel and exported remainder', () => {
    const options = { additive: true, remainderLabel: 'Other', truncatedTotal: 125 }
    expect(fitBreakdownRows(rows, 3, options).rows.map((row) => row.value)).toEqual([40, 25, 60])
    expect(fitBreakdownRows(rows, rows.length + 1, options).rows.map((row) => row.value)).toEqual([40, 25, 20, 10, 5, 25])
  })
})

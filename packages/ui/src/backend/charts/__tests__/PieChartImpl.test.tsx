import { donutCenterFontSize } from '../PieChartImpl'

describe('donutCenterFontSize', () => {
  test('a short total keeps the largest size', () => {
    expect(donutCenterFontSize('66', 60)).toBe(24)
  })

  test('a long money total shrinks to fit the hole', () => {
    const size = donutCenterFontSize('$1,445,831.00', 60)
    expect(size).toBeLessThan(24)
    expect('$1,445,831.00'.length * size * 0.62).toBeLessThanOrEqual(60 * 2 * 0.8)
  })

  test('never goes below the minimum size', () => {
    expect(donutCenterFontSize('$123,456,789,012.00', 10)).toBe(10)
  })
})

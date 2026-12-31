import { gaugeFraction, gaugeSegments, resolveTone, thresholdRanges } from '../lib/dashboard-tiles'

describe('gaugeSegments', () => {
  test('splits the dial into its bands in order, the last running to max', () => {
    expect(gaugeSegments(0, 100, [{ upTo: null, tone: 'success' }, { upTo: 25, tone: 'error' }, { upTo: 60, tone: 'warning' }])).toEqual([
      { from: 0, to: 0.25, upTo: 25, tone: 'error' },
      { from: 0.25, to: 0.6, upTo: 60, tone: 'warning' },
      { from: 0.6, to: 1, upTo: 100, tone: 'success' },
    ])
  })

  test('clamps bands to the range and fills an uncovered end with neutral', () => {
    expect(gaugeSegments(0, 100, [{ upTo: -10, tone: 'error' }, { upTo: 40, tone: 'warning' }])).toEqual([
      { from: 0, to: 0.4, upTo: 40, tone: 'warning' },
      { from: 0.4, to: 1, upTo: 100, tone: 'neutral' },
    ])
    expect(gaugeSegments(0, 100, [{ upTo: 500, tone: 'success' }, { upTo: null, tone: 'error' }])).toEqual([
      { from: 0, to: 1, upTo: 100, tone: 'success' },
    ])
  })

  test('without bands the dial is one neutral segment; an empty range has none', () => {
    expect(gaugeSegments(10, 20, undefined)).toEqual([{ from: 0, to: 1, upTo: 20, tone: 'neutral' }])
    expect(gaugeSegments(5, 5, [{ upTo: null, tone: 'success' }])).toEqual([])
  })
})

describe('gauge bands from the reports feedback (0..1,000,000, 600,000 Good, 300,000 Critical)', () => {
  const bands = [{ upTo: 600000, tone: 'success' as const }, { upTo: 300000, tone: 'error' as const }]

  test('the dial shows both bands in value order, the rest of the dial uncoloured', () => {
    expect(gaugeSegments(0, 1000000, bands)).toEqual([
      { from: 0, to: 0.3, upTo: 300000, tone: 'error' },
      { from: 0.3, to: 0.6, upTo: 600000, tone: 'success' },
      { from: 0.6, to: 1, upTo: 1000000, tone: 'neutral' },
    ])
    expect(gaugeFraction(816000, 0, 1000000)).toBeCloseTo(0.816)
  })

  test('816,000 is above every band, so it has no tone; the editor says so', () => {
    expect(resolveTone(816000, bands)).toBe('neutral')
    expect(thresholdRanges(bands, { min: 0, max: 1000000 })).toEqual([
      { from: 0, to: 300000, tone: 'error', covered: true },
      { from: 300000, to: 600000, tone: 'success', covered: true },
      { from: 600000, to: 1000000, tone: 'neutral', covered: false },
    ])
  })

  test('an open-ended last band colours the value and the whole dial', () => {
    const open = [{ upTo: 300000, tone: 'error' as const }, { upTo: 600000, tone: 'warning' as const }, { upTo: null, tone: 'success' as const }]
    expect(resolveTone(816000, open)).toBe('success')
    expect(gaugeSegments(0, 1000000, open).map((segment) => segment.tone)).toEqual(['error', 'warning', 'success'])
    expect(thresholdRanges(open, { min: 0, max: 1000000 }).every((range) => range.covered)).toBe(true)
  })
})

describe('thresholdRanges', () => {
  test('metric thresholds without bounds are open at both ends', () => {
    expect(thresholdRanges([{ upTo: 10, tone: 'error' }, { upTo: 20, tone: 'success' }])).toEqual([
      { from: null, to: 10, tone: 'error', covered: true },
      { from: 10, to: 20, tone: 'success', covered: true },
      { from: 20, to: null, tone: 'neutral', covered: false },
    ])
    expect(thresholdRanges([{ upTo: null, tone: 'warning' }])).toEqual([{ from: null, to: null, tone: 'warning', covered: true }])
    expect(thresholdRanges([])).toEqual([])
  })

  test('skips bands outside a gauge range and stops at its maximum', () => {
    expect(thresholdRanges([{ upTo: -5, tone: 'error' }, { upTo: 500, tone: 'success' }, { upTo: 900, tone: 'warning' }], { min: 0, max: 100 })).toEqual([
      { from: 0, to: 100, tone: 'success', covered: true },
    ])
  })
})

import { analyzeProcessBehavior, XMR_SCALING_FACTOR } from '../processBehavior'

const routine = [10, 12, 9, 11, 10, 13, 9, 11, 12, 10, 11, 9]

describe('analyzeProcessBehavior', () => {
  it('reports insufficient data below the minimum point count', () => {
    expect(analyzeProcessBehavior([1, 2, 3, 4, 5, 6]).status).toBe('insufficient')
  })

  it('reports insufficient data when the series contains non-finite values', () => {
    expect(analyzeProcessBehavior([1, 2, 3, Number.NaN, 5, 6, 7, 8]).status).toBe('insufficient')
  })

  it('computes the centre line and natural process limits from the moving range', () => {
    const values = [10, 12, 10, 12, 10, 12, 10, 12]
    const result = analyzeProcessBehavior(values)
    expect(result.centre).toBe(11)
    expect(result.upper).toBeCloseTo(11 + XMR_SCALING_FACTOR * 2)
    expect(result.lower).toBeCloseTo(11 - XMR_SCALING_FACTOR * 2)
  })

  it('classifies routine variation as routine', () => {
    const result = analyzeProcessBehavior(routine)
    expect(result.status).toBe('routine')
    expect(result.direction).toBeNull()
    expect(result.signalIndexes).toEqual([])
  })

  it('flags a point above the upper limit as an upward signal', () => {
    const result = analyzeProcessBehavior([...routine, 40])
    expect(result.status).toBe('signal')
    expect(result.rule).toBe('outside-limits')
    expect(result.direction).toBe('up')
    expect(result.signalIndexes).toEqual([routine.length])
  })

  it('flags a drop below the lower limit as a downward signal when negatives are allowed', () => {
    const result = analyzeProcessBehavior([...routine, -20], { nonNegative: false })
    expect(result.status).toBe('signal')
    expect(result.direction).toBe('down')
  })

  it('clamps the lower limit at zero for non-negative metrics', () => {
    const result = analyzeProcessBehavior([1, 0, 2, 0, 1, 0, 2, 0])
    expect(result.lower).toBe(0)
  })

  it('detects a trailing run of eight points on one side of the centre as a shift', () => {
    const values = [8, 9, 8, 9, 8, 9, 8, 9, 11, 12, 11, 12, 11, 12, 11, 12]
    const result = analyzeProcessBehavior(values)
    expect(result.status).toBe('shift')
    expect(result.rule).toBe('run')
    expect(result.direction).toBe('up')
    expect(result.signalIndexes).toHaveLength(8)
  })

  it('detects three of the last four points near a limit', () => {
    const values = [10, 10, 10, 11, 9, 10, 11, 9, 10, 14, 14, 10, 14]
    const result = analyzeProcessBehavior(values)
    expect(result.status).toBe('signal')
    expect(result.rule).toBe('near-limit')
    expect(result.direction).toBe('up')
  })

  it('treats a perfectly flat series as routine', () => {
    const result = analyzeProcessBehavior([5, 5, 5, 5, 5, 5, 5, 5])
    expect(result.status).toBe('routine')
    expect(result.upper).toBe(5)
  })

  it('keeps an old outlier as an outside point without letting it drive the status', () => {
    const result = analyzeProcessBehavior([10, 40, 12, 9, 11, 10, 13, 9, 11, 12, 10])
    expect(result.status).toBe('routine')
    expect(result.outsideIndexes).toEqual([1])
    expect(result.signalIndexes).toEqual([])
  })

  it('reports a sustained drop after an early spike as a shift', () => {
    const result = analyzeProcessBehavior([30, 120, 40, 0, 0, 0, 0, 0, 0, 0, 0, 0])
    expect(result.status).toBe('shift')
    expect(result.direction).toBe('down')
  })

  it('does not call values sitting on a zero floor unusually low', () => {
    const result = analyzeProcessBehavior([0, 5, 0, 6, 0, 4, 0, 0, 0, 0])
    expect(result.lower).toBe(0)
    expect(result.status).not.toBe('signal')
  })
})

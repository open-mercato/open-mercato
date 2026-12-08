import { formatDurationSeconds } from '../time'

describe('formatDurationSeconds', () => {
  it('formats seconds only below one minute', () => {
    expect(formatDurationSeconds(45, 'en')).toBe(new Intl.NumberFormat('en', { style: 'unit', unit: 'second', unitDisplay: 'short' }).format(45))
  })

  it('formats minutes and seconds below one hour', () => {
    const minutes = new Intl.NumberFormat('en', { style: 'unit', unit: 'minute', unitDisplay: 'short' }).format(2)
    const seconds = new Intl.NumberFormat('en', { style: 'unit', unit: 'second', unitDisplay: 'short' }).format(30)
    expect(formatDurationSeconds(150, 'en')).toBe(`${minutes} ${seconds}`)
    expect(formatDurationSeconds(120, 'en')).toBe(minutes)
  })

  it('formats hours and minutes and drops seconds from one hour on', () => {
    const hours = new Intl.NumberFormat('en', { style: 'unit', unit: 'hour', unitDisplay: 'short' }).format(1)
    const minutes = new Intl.NumberFormat('en', { style: 'unit', unit: 'minute', unitDisplay: 'short' }).format(5)
    expect(formatDurationSeconds(3905, 'en')).toBe(`${hours} ${minutes}`)
    expect(formatDurationSeconds(3600, 'en')).toBe(hours)
  })

  it('clamps invalid, negative and fractional input to whole non-negative seconds', () => {
    const zero = new Intl.NumberFormat('en', { style: 'unit', unit: 'second', unitDisplay: 'short' }).format(0)
    expect(formatDurationSeconds(-5, 'en')).toBe(zero)
    expect(formatDurationSeconds(Number.NaN, 'en')).toBe(zero)
    expect(formatDurationSeconds(null, 'en')).toBe(zero)
    expect(formatDurationSeconds(0.9, 'en')).toBe(zero)
  })

  it('follows the requested locale', () => {
    const polish = formatDurationSeconds(150, 'pl')
    expect(polish).toContain(new Intl.NumberFormat('pl', { style: 'unit', unit: 'minute', unitDisplay: 'short' }).format(2))
  })
})

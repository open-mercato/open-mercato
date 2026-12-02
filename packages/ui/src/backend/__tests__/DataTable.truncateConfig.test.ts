/** @jest-environment jsdom */
import { getColumnTruncateConfig } from '../DataTable'

describe('getColumnTruncateConfig — meta.maxWidth', () => {
  it('honours a string maxWidth', () => {
    expect(getColumnTruncateConfig('foo', undefined, { maxWidth: '300px' }).maxWidth).toBe('300px')
  })

  it('converts a numeric maxWidth to px instead of falling back to the default', () => {
    expect(getColumnTruncateConfig('foo', undefined, { maxWidth: 320 }).maxWidth).toBe('320px')
    expect(getColumnTruncateConfig('name', undefined, { maxWidth: 400 }).maxWidth).toBe('400px')
  })

  it('ignores invalid numeric values and keeps the default', () => {
    expect(getColumnTruncateConfig('foo', undefined, { maxWidth: 0 }).maxWidth).toBe('150px')
    expect(getColumnTruncateConfig('foo', undefined, { maxWidth: Number.NaN }).maxWidth).toBe('150px')
  })
})

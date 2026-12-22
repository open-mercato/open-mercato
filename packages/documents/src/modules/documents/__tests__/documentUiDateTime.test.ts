import { formatDateTime } from '../backend/documents/documentUi'

const instant = '2026-07-14T11:00:00.000Z'

it('preserves the two-argument formatting used by templates and related-document callers', () => {
  expect(formatDateTime(instant, 'Unknown')).toBe(new Date(instant).toLocaleString())
  expect(formatDateTime(instant, 'Unknown', undefined)).toBe(formatDateTime(instant, 'Unknown'))
})

it.each(['pl-PL', 'en-GB'])('honors the selected locale %s', (locale) => {
  expect(formatDateTime(instant, 'Unknown', locale)).toBe(new Date(instant).toLocaleString(locale))
})

it.each([null, undefined, '', 'not-a-date'])('preserves the fallback for %p with and without a locale', (value) => {
  expect(formatDateTime(value, 'Unknown')).toBe('Unknown')
  expect(formatDateTime(value, 'Unknown', 'pl-PL')).toBe('Unknown')
})

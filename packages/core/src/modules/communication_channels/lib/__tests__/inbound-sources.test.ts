import {
  INBOUND_SOURCES_MAX_ENTRIES,
  formatInboundSourceIssuesError,
  inboundSourcesBodySchema,
  inboundSourcesVersion,
  isDefaultInboundSources,
  missingInboundSources,
  parseInboundSourceIssueError,
  readStoredInboundSources,
  resolveInboundSourcesSelection,
} from '../inbound-sources'
import type { InboundSourceOption } from '../adapter'

const AVAILABLE: InboundSourceOption[] = [
  { id: 'INBOX', name: 'INBOX', selectable: true },
  { id: 'Offers', name: 'Offers', selectable: true },
  { id: 'offers', name: 'offers', selectable: true },
  { id: 'Sent', name: 'Sent', selectable: false, unselectableReason: 'not_inbound' },
  { id: '[Gmail]', name: '[Gmail]', selectable: false, unselectableReason: 'not_selectable' },
]

describe('inboundSourcesBodySchema', () => {
  it('accepts null and a non-empty list', () => {
    expect(inboundSourcesBodySchema.safeParse({ inboundSources: null }).success).toBe(true)
    expect(inboundSourcesBodySchema.safeParse({ inboundSources: ['Offers'] }).success).toBe(true)
  })

  it('rejects an empty list, too many entries, control characters and unknown keys', () => {
    expect(inboundSourcesBodySchema.safeParse({ inboundSources: [] }).success).toBe(false)
    const tooMany = Array.from({ length: INBOUND_SOURCES_MAX_ENTRIES + 1 }, (_, index) => `F${index}`)
    expect(inboundSourcesBodySchema.safeParse({ inboundSources: tooMany }).success).toBe(false)
    expect(inboundSourcesBodySchema.safeParse({ inboundSources: ['bad\u0000name'] }).success).toBe(false)
    expect(inboundSourcesBodySchema.safeParse({ inboundSources: ['x'.repeat(513)] }).success).toBe(false)
    expect(inboundSourcesBodySchema.safeParse({ inboundSources: ['Offers'], extra: true }).success).toBe(false)
  })
})

describe('resolveInboundSourcesSelection', () => {
  it('stores exactly INBOX, in any case, as the default', () => {
    expect(resolveInboundSourcesSelection(['INBOX'], AVAILABLE)).toEqual({ ok: true, sources: null })
    expect(resolveInboundSourcesSelection(['inbox', 'Inbox'], AVAILABLE)).toEqual({ ok: true, sources: null })
  })

  it('keeps other mailbox names case-sensitive and removes duplicates', () => {
    expect(resolveInboundSourcesSelection(['Offers', 'offers', 'Offers', 'inbox'], AVAILABLE)).toEqual({
      ok: true,
      sources: ['Offers', 'offers', 'INBOX'],
    })
  })

  it('reports unknown and unselectable entries per index', () => {
    const result = resolveInboundSourcesSelection(['Offers', 'Missing', 'Sent', '[Gmail]'], AVAILABLE)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.codes).toEqual({
      'inboundSources.1': 'unknown_source',
      'inboundSources.2': 'not_inbound',
      'inboundSources.3': 'not_selectable',
    })
    expect(Object.keys(result.fieldErrors)).toEqual(['inboundSources.1', 'inboundSources.2', 'inboundSources.3'])
  })

  it('passes null through as the default', () => {
    expect(resolveInboundSourcesSelection(null, AVAILABLE)).toEqual({ ok: true, sources: null })
  })
})

describe('stored value helpers', () => {
  it('reads anything but a non-empty string array as the default', () => {
    expect(readStoredInboundSources(null)).toBeNull()
    expect(readStoredInboundSources([])).toBeNull()
    expect(readStoredInboundSources('Offers')).toBeNull()
    expect(readStoredInboundSources(['Offers', 3, ''])).toEqual(['Offers'])
    expect(isDefaultInboundSources(['INBOX'])).toBe(true)
    expect(isDefaultInboundSources(['Offers'])).toBe(false)
  })

  it('uses the change time as version and falls back to the creation time', () => {
    const createdAt = new Date('2026-11-01T00:00:00.000Z')
    expect(inboundSourcesVersion({ createdAt, inboundSourcesUpdatedAt: null })).toBe('2026-11-01T00:00:00.000Z')
    expect(
      inboundSourcesVersion({ createdAt, inboundSourcesUpdatedAt: new Date('2026-11-29T10:00:00.000Z') }),
    ).toBe('2026-11-29T10:00:00.000Z')
  })

  it('lists configured entries the provider no longer reports', () => {
    expect(missingInboundSources(['Offers', 'Gone'], AVAILABLE)).toEqual(['Gone'])
    expect(missingInboundSources(null, AVAILABLE)).toEqual([])
  })

  it('round-trips the source issue error', () => {
    const error = formatInboundSourceIssuesError([
      { source: 'Gone', code: 'not_found' },
      { source: 'Gone', code: 'unavailable' },
      { source: 'Old', code: 'not_found' },
    ])
    expect(error).toBe('inbound_source_unavailable:["Gone","Old"]')
    expect(parseInboundSourceIssueError(error)).toEqual(['Gone', 'Old'])
    expect(parseInboundSourceIssueError('ETIMEDOUT')).toEqual([])
  })
})

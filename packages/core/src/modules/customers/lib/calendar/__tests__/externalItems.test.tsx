/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render, screen } from '@testing-library/react'
import {
  EXTERNAL_SOURCE_MAX_ITEMS,
  fetchExternalCalendarItems,
  mapExternalItemToCalendarItem,
  resolveCalendarJoinUrl,
  resolveRenderableMeetingEntryPoints,
  type CalendarExternalItem,
  type CalendarItemSource,
} from '../externalItems'
import { findConflicts } from '../conflicts'
import { groupCalendarItemsByDay } from '../range'
import { EventBlock } from '../../../components/calendar/EventBlock'
import { EventPeekPopover } from '../../../components/calendar/EventPeekPopover'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string, params?: Record<string, string | number>) => {
    let text = fallback ?? _key
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replace(`{${k}}`, String(v))
      }
    }
    return text
  },
  useLocale: () => 'en-US',
}))

jest.mock('@open-mercato/ui/backend/injection/useRegisteredComponent', () => ({
  useRegisteredComponent: (_id: string, Fallback: React.ComponentType<unknown>) => Fallback,
}))

function makeExternal(overrides: Partial<CalendarExternalItem> = {}): CalendarExternalItem {
  return {
    key: 'evt-1',
    sourceId: 'calendar_sync',
    id: '11111111-1111-4111-8111-111111111111',
    startsAt: '2026-12-15T10:00:00.000Z',
    endsAt: '2026-12-15T11:00:00.000Z',
    allDay: false,
    ownerUserId: 'user-1',
    kind: 'meeting',
    busy: true,
    redacted: false,
    title: 'External Sync Meeting',
    location: 'Room 101',
    meetingUrl: 'https://meet.google.com/abc-defg-hij',
    meetingProvider: 'google_meet',
    externalUrl: 'https://calendar.google.com/event?eid=abc',
    sourceLabelKey: 'Google Calendar',
    ...overrides,
  }
}

describe('fetchExternalCalendarItems', () => {
  const range = {
    from: new Date('2026-12-15T00:00:00.000Z'),
    to: new Date('2026-12-16T00:00:00.000Z'),
  }

  it.each(['America/New_York', 'Asia/Tokyo'])('groups a Warsaw all-day event across DST by its original dates in %s', (viewerZone) => {
    const item = mapExternalItemToCalendarItem(makeExternal({
      allDay: true,
      timezone: 'Europe/Warsaw',
      startsAt: '2026-03-27T23:00:00Z',
      endsAt: '2026-03-30T22:00:00Z',
    }))!
    const days = [27, 28, 29, 30, 31].map((day) => new Date(2026, 2, day, 12))
    expect([...groupCalendarItemsByDay([item], viewerZone, days).keys()]).toEqual(['2026-03-28', '2026-03-29', '2026-03-30'])
  })

  it('caps items at 500 per source and collects failed sources without throwing', async () => {
    const oversizedSource: CalendarItemSource = {
      id: 'ok-source',
      labelKey: 'source.ok',
      fetchItems: async () => ({
        items: Array.from({ length: EXTERNAL_SOURCE_MAX_ITEMS + 5 }, (_, idx) =>
          makeExternal({ key: `k-${idx}`, id: `id-${idx}` }),
        ),
        truncated: false,
      }),
    }
    const failingSource: CalendarItemSource = {
      id: 'bad-source',
      labelKey: 'source.bad',
      fetchItems: async () => {
        throw new Error('network down')
      },
    }

    const controller = new AbortController()
    const result = await fetchExternalCalendarItems([oversizedSource, failingSource], range, controller.signal)
    expect(result.items).toHaveLength(EXTERNAL_SOURCE_MAX_ITEMS)
    expect(result.truncated).toBe(true)
    expect(result.failedSources).toEqual([{ id: 'bad-source', labelKey: 'source.bad' }])
  })
})

describe('external item conflicts, Join URL resolution, and render-time URI safety', () => {
  it('flags conflicts with busy external items but ignores free external items', () => {
    const busyExternal = mapExternalItemToCalendarItem(makeExternal({ key: 'busy-1', busy: true, ownerUserId: 'user-1' }))!
    const freeExternal = mapExternalItemToCalendarItem(makeExternal({ key: 'free-1', busy: false, ownerUserId: 'user-1' }))!
    const crmMeeting = {
      ...busyExternal,
      id: 'crm-1',
      external: null,
      raw: { id: 'crm-1', interactionType: 'meeting', status: 'planned' },
    }

    const conflictsWithBusy = findConflicts([crmMeeting, busyExternal])
    expect(conflictsWithBusy.get('crm-1')).toEqual([busyExternal.id])

    const conflictsWithFree = findConflicts([crmMeeting, freeExternal])
    expect(conflictsWithFree.size).toBe(0)
  })

  it('prefers meetingUrl over location for Join and rejects unsafe schemes', () => {
    expect(
      resolveCalendarJoinUrl({
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        location: 'https://other.example.com/room',
      }),
    ).toBe('https://meet.google.com/abc-defg-hij')

    expect(
      resolveCalendarJoinUrl({
        meetingUrl: 'javascript:alert(1)',
        location: 'https://fallback.example.com/room',
      }),
    ).toBe('https://fallback.example.com/room')

    expect(resolveCalendarJoinUrl({ meetingUrl: 'javascript:alert(1)', location: 'Conference Room B' })).toBeNull()
  })

  it('marks non-conforming meeting entry points as plain text at render time', () => {
    const renderable = resolveRenderableMeetingEntryPoints({
      entryPoints: [
        { type: 'video', uri: 'https://meet.google.com/abc-defg-hij', label: 'Google Meet' },
        { type: 'video', uri: 'javascript:alert(1)', label: 'Bad JS' },
        { type: 'phone', uri: 'tel:+1-555-0100', label: '+1 555 0100' },
        { type: 'phone', uri: 'https://not-tel.example.com', label: 'Bad Phone' },
      ],
    })
    expect(renderable.map((e) => e.isSafeLink)).toEqual([true, false, true, false])
  })

  it('renders redacted external EventBlock as Busy and read-only peek without Edit/Cancel', () => {
    const redactedItem = mapExternalItemToCalendarItem(
      makeExternal({ redacted: true, kind: 'busy', title: 'Secret Private Meeting' }),
    )!
    render(
      <EventBlock
        item={redactedItem}
        top={0}
        height={60}
        insetInlineStart="0%"
        width="100%"
        conflicted={false}
        highlighted={false}
        nowMs={Date.now()}
      />,
    )
    expect(screen.getByText('Busy')).toBeTruthy()
    expect(screen.queryByText('Secret Private Meeting')).toBeNull()
  })

  it('renders unsafe meetingDetails entry points as plain text (no anchor) in EventPeekPopover', () => {
    const item = {
      ...mapExternalItemToCalendarItem(makeExternal())!,
      external: null,
      meetingDetails: {
        entryPoints: [
          { type: 'video' as const, uri: 'https://meet.google.com/ok', label: 'Safe Video' },
          { type: 'video' as const, uri: 'javascript:alert(1)', label: 'Unsafe JS' },
        ],
      },
    }
    render(
      <EventPeekPopover
        item={item}
        open
        joinUrl="https://meet.google.com/ok"
        onOpenChange={() => {}}
        onJoin={() => {}}
        onEdit={() => {}}
      >
        <button type="button">Trigger</button>
      </EventPeekPopover>,
    )
    const safeLink = screen.getByText('Safe Video').closest('a')
    expect(safeLink).not.toBeNull()
    expect(safeLink?.getAttribute('href')).toBe('https://meet.google.com/ok')
    expect(safeLink?.getAttribute('rel')).toBe('noopener noreferrer')

    const unsafeText = screen.getByText('Unsafe JS')
    expect(unsafeText.closest('a')).toBeNull()
  })
})

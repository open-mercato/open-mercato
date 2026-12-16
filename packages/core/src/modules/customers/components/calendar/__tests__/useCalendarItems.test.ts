/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from '@testing-library/react'
import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { MAX_WINDOW_ITEMS, mergeInteractionPayloads, useCalendarItems } from '../useCalendarItems'
import type { CalendarInteractionPayload } from '../types'

const apiCallMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

function interaction(id: string, scheduledAt: string): CalendarInteractionPayload {
  return {
    id,
    interactionType: 'meeting',
    title: `Meeting ${id}`,
    status: 'planned',
    scheduledAt,
    durationMinutes: 60,
    recurrenceRule: 'FREQ=WEEKLY',
  }
}

const range = {
  from: new Date('2026-08-03T00:00:00.000Z'),
  to: new Date('2026-08-09T23:59:59.999Z'),
}

test('hides the previous organization immediately and ignores reads superseded by a switch', async () => {
  const first = { organizationId: 'first', tenantId: 'tenant' }
  const second = { organizationId: 'second', tenantId: 'tenant' }
  const activityTypes = { label: 'First meeting', color: '#123456', icon: 'calendar' }
  const resumeSecondRead = Promise.withResolvers<void>()
  let selected = first

  apiCallMock.mockImplementation(async (url: string) => {
    const scope = selected
    if (scope === second) await resumeSecondRead.promise
    const items = url === '/api/customers/dictionaries/activity-types'
      ? [{ value: 'meeting', ...(scope === first ? activityTypes : { label: 'Second meeting' }) }]
      : url.includes('recurrenceMasters')
        ? []
        : [{ ...interaction(scope.organizationId, '2026-08-03T10:00:00.000Z'), recurrenceRule: null }]
    return { ok: true, status: 200, result: { items } }
  })

  emitOrganizationScopeChanged(first)
  const { result } = renderHook(() => useCalendarItems(range))
  await waitFor(() => {
    expect(result.current.items).toHaveLength(1)
    expect(result.current.typeLabels.meeting).toBe(activityTypes.label)
  })

  apiCallMock.mockClear()
  act(() => {
    selected = second
    emitOrganizationScopeChanged(second)
  })
  expect(result.current).toMatchObject({
    items: [], typeLabels: {}, typeColors: {}, typeIcons: {}, isLoading: true, error: null, truncated: false,
  })
  expect(apiCallMock.mock.calls.map(([url]) => url)).toEqual(expect.arrayContaining([
    '/api/customers/dictionaries/activity-types',
    expect.stringContaining('/api/customers/interactions?'),
  ]))
  const secondSignals: AbortSignal[] = apiCallMock.mock.calls.map(([, options]) => options.signal)

  act(() => {
    selected = first
    emitOrganizationScopeChanged(first)
  })
  await waitFor(() => expect(result.current.items).toHaveLength(1))
  expect(secondSignals.every((signal) => signal.aborted)).toBe(true)
  await act(async () => resumeSecondRead.resolve())

  expect(result.current.items.map(({ title }) => title)).toEqual(['Meeting first'])
  expect(result.current.typeLabels.meeting).toBe(activityTypes.label)
  expect(result.current.typeColors.meeting).toBe(activityTypes.color)
  expect(result.current.typeIcons.meeting).toBe(activityTypes.icon)
})

describe('useCalendarItems recurring masters (#4735)', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
  })

  test('fetches recurring masters outside the visible window and expands them into it', async () => {
    const master = interaction('series-1', '2026-07-27T10:00:00.000Z')
    apiCallMock.mockImplementation(async (url: unknown) => {
      const requestUrl = String(url)
      if (requestUrl === '/api/customers/dictionaries/activity-types') {
        return { ok: true, status: 200, result: { items: [] } }
      }
      if (requestUrl.includes('recurrenceMasters=true')) {
        return { ok: true, status: 200, result: { items: [master] } }
      }
      return { ok: true, status: 200, result: { items: [] } }
    })

    const { result } = renderHook(() => useCalendarItems({
      from: new Date('2026-08-03T00:00:00.000Z'),
      to: new Date('2026-08-09T23:59:59.999Z'),
    }))

    await waitFor(() => expect(result.current.isLoading).toBe(false))

    expect(apiCallMock.mock.calls.some(([url]) => String(url).includes('recurrenceMasters=true'))).toBe(true)
    expect(result.current.error).toBeNull()
    expect(result.current.items).toHaveLength(1)
    expect(result.current.items[0]?.id).toBe('series-1:1')
    expect(result.current.items[0]?.start.toISOString()).toBe('2026-08-03T10:00:00.000Z')
  })

  test('deduplicates masters already returned by the regular window query', () => {
    const inWindow = interaction('series-1', '2026-08-03T10:00:00.000Z')
    const duplicate = { ...inWindow, title: 'Duplicate copy' }
    const olderMaster = interaction('series-2', '2026-07-27T12:00:00.000Z')

    const result = mergeInteractionPayloads([inWindow], [duplicate, olderMaster])

    expect(result.truncated).toBe(false)
    expect(result.payloads).toEqual([inWindow, olderMaster])
  })

  test('reserves capped result space for recurring masters while keeping the regular copy of duplicates', () => {
    const windowPayloads = Array.from({ length: MAX_WINDOW_ITEMS }, (_, index) =>
      interaction(`window-${index}`, '2026-08-03T10:00:00.000Z'),
    )
    const recurringOnly = interaction('master-only', '2026-07-27T12:00:00.000Z')
    const duplicate = { ...windowPayloads[0]!, title: 'Duplicate copy' }

    const result = mergeInteractionPayloads(windowPayloads, [duplicate, recurringOnly])

    expect(result.truncated).toBe(true)
    expect(result.payloads).toHaveLength(MAX_WINDOW_ITEMS)
    expect(result.payloads[0]).toBe(windowPayloads[0])
    expect(result.payloads).toContain(recurringOnly)
  })
})

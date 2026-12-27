/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import plDict from '../../../i18n/pl.json'
import { InlineActivityComposer } from '../InlineActivityComposer'
import { buildTaskSubmitPayload } from '../TaskForm'
import { mapInteractionRecordToTodoSummary } from '../../../lib/interactionCompatibility'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: jest.fn(async () => ({})),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

type WeekProps = React.ComponentProps<typeof import('../MiniWeekCalendar').MiniWeekCalendar>

const miniWeekCalendarMock = jest.fn(({ onSelectedDayChange, selectedDay, renderDayAction }: WeekProps) => (
  <div data-testid="mini-week-calendar">
    <button type="button" onClick={() => onSelectedDayChange?.(new Date(2026, 1, 2))}>Browse February 2</button>
    {selectedDay && renderDayAction?.(selectedDay)}
  </div>
))

jest.mock('../MiniWeekCalendar', () => ({
  MiniWeekCalendar: (props: WeekProps) => miniWeekCalendarMock(props),
}))

describe('InlineActivityComposer', () => {
  beforeEach(() => {
    localStorage.clear()
    jest.clearAllMocks()
  })

  it('renders a 3-row autosize description textarea with an explicit label', () => {
    renderWithProviders(
      <InlineActivityComposer entityType="person" entityId="person-1" />,
    )

    const textarea = screen.getByRole('textbox', {
      name: /Description/i,
    }) as HTMLTextAreaElement
    expect(textarea).toBeInTheDocument()
    expect(textarea.rows).toBe(3)
    expect(textarea.className).toEqual(expect.stringContaining('min-h-18'))
    expect(textarea.className).toEqual(expect.stringContaining('resize-none'))
  })

  describe('activity timestamps', () => {
    beforeEach(() => {
      jest.useFakeTimers()
      jest.setSystemTime(new Date(2026, 0, 15, 12))
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    it('formats the selected date in the composer using the app locale', () => {
      jest.setSystemTime(new Date(2026, 10, 15, 12))
      renderWithProviders(
        <InlineActivityComposer entityType="person" entityId="person-1" />,
        { locale: 'pl', dict: plDict },
      )

      const datePicker = screen.getByRole('button', { name: 'Data i godzina' })
      fireEvent.click(datePicker)
      fireEvent.click(screen.getByRole('button', { name: /10 listopada/ }))
      fireEvent.change(screen.getByLabelText('Hour'), { target: { value: '16' } })
      fireEvent.change(screen.getByLabelText('Minute'), { target: { value: '05' } })
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))

      const localizedDate = new Intl.DateTimeFormat('pl', { dateStyle: 'medium', timeStyle: 'short' })
        .format(new Date(2026, 10, 10, 16, 5))
      expect(datePicker).toHaveTextContent(localizedDate)
    })

    it.each([
      { day: 13, status: 'done', timestampField: 'occurredAt' },
      { day: 17, status: 'planned', timestampField: 'scheduledAt' },
    ])('saves the selected date and time as $status on the active customer and deal', async ({ day, status, timestampField }) => {
      const onActivityCreated = jest.fn()
      const runGuardedMutation = jest.fn(<Result,>(operation: () => Promise<Result>) => operation())
      renderWithProviders(
        <InlineActivityComposer
          entityType="company"
          entityId="company-1"
          dealId="deal-1"
          onActivityCreated={onActivityCreated}
          runGuardedMutation={runGuardedMutation}
        />,
      )

      fireEvent.click(screen.getByRole('button', { name: 'Date and time' }))
      fireEvent.click(screen.getByRole('button', { name: new RegExp(`January ${day}`) }))
      fireEvent.change(screen.getByLabelText('Hour'), { target: { value: '09' } })
      fireEvent.change(screen.getByLabelText('Minute'), { target: { value: '30' } })
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), { target: { value: 'Renewal call' } })
      fireEvent.click(screen.getByRole('button', { name: status === 'planned' ? 'Schedule call' : 'Log call' }))

      await waitFor(() => expect(onActivityCreated).toHaveBeenCalledTimes(1))
      const payload = {
        entityId: 'company-1',
        dealId: 'deal-1',
        interactionType: 'call',
        body: 'Renewal call',
        status,
        occurredAt: null,
        scheduledAt: null,
        [timestampField]: new Date(2026, 0, day, 9, 30).toISOString(),
      }
      expect(runGuardedMutation).toHaveBeenCalledWith(expect.any(Function), payload, expect.any(Function))
      expect(apiCallOrThrow).toHaveBeenCalledWith('/api/customers/interactions', expect.objectContaining({
        method: 'POST',
        body: JSON.stringify(payload),
      }))
      expect(screen.getByRole('button', { name: 'Date and time' })).toHaveTextContent('Now')
    })

    it('browses without editing the draft and requires confirmation to transfer an agenda day', async () => {
      const onSelectedDayChange = jest.fn()
      const onActivityCreated = jest.fn()
      renderWithProviders(
        <InlineActivityComposer entityType="deal" entityId="company-1" dealId="deal-1"
          onSelectedDayChange={onSelectedDayChange} onActivityCreated={onActivityCreated} />,
      )
      const description = screen.getByRole('textbox', { name: 'Description' })
      const trigger = screen.getByRole('button', { name: 'Date and time' })
      const agenda = screen.getByRole('region', { name: 'Agenda' })
      expect(agenda).not.toContainElement(trigger)
      fireEvent.change(description, { target: { value: 'Review renewal' } })
      fireEvent.click(screen.getByRole('button', { name: 'Meeting' }))
      fireEvent.click(screen.getByRole('button', { name: 'Browse February 2' }))
      expect(onSelectedDayChange).toHaveBeenCalledWith(new Date(2026, 1, 2))
      expect(trigger).toHaveTextContent('Now')
      const transfer = screen.getByRole('button', { name: /Use .* for meeting/ })
      fireEvent.click(transfer)
      expect(screen.getByLabelText('Hour')).toHaveValue('12')
      expect(screen.getByRole('button', { name: /February 2(nd)?, 2026, selected/ })).toBeInTheDocument()
      fireEvent.keyDown(screen.getByLabelText('Minute'), { key: 'Enter', ctrlKey: true })
      expect(apiCallOrThrow).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      act(() => { jest.advanceTimersByTime(1) })
      expect(trigger).toHaveFocus()
      expect(trigger).toHaveTextContent('Now')
      expect(description).toHaveValue('Review renewal')
      fireEvent.click(transfer)
      fireEvent.change(screen.getByLabelText('Hour'), { target: { value: '09' } })
      fireEvent.change(screen.getByLabelText('Minute'), { target: { value: '45' } })
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      act(() => { jest.advanceTimersByTime(1) })
      expect(trigger).toHaveFocus()
      expect(screen.getByRole('status')).toHaveTextContent('Planned activities')
      fireEvent.click(screen.getByRole('button', { name: 'Schedule meeting' }))
      await waitFor(() => expect(onActivityCreated).toHaveBeenCalledTimes(1))
      expect(JSON.parse((apiCallOrThrow as jest.Mock).mock.calls[0][1].body)).toMatchObject({
        interactionType: 'meeting', status: 'planned', body: 'Review renewal',
        scheduledAt: new Date(2026, 1, 2, 9, 45).toISOString(), occurredAt: null,
      })
    })

    it('preserves the chosen time, reverts a canceled transfer and allows returning to Now', () => {
      renderWithProviders(<InlineActivityComposer entityType="person" entityId="person-1" />)
      fireEvent.click(screen.getByRole('button', { name: 'Date and time' }))
      fireEvent.click(screen.getByRole('button', { name: /January 13/ }))
      fireEvent.change(screen.getByLabelText('Hour'), { target: { value: '14' } })
      fireEvent.change(screen.getByLabelText('Minute'), { target: { value: '35' } })
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      const previous = screen.getByRole('status').textContent
      fireEvent.click(screen.getByRole('button', { name: 'Browse February 2' }))
      const transfer = screen.getByRole('button', { name: /Use .* for call/ })
      fireEvent.click(transfer)
      expect(screen.getByLabelText('Hour')).toHaveValue('14')
      expect(screen.getByLabelText('Minute')).toHaveValue('35')
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(screen.getByRole('status').textContent).toBe(previous)
      fireEvent.click(transfer)
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      expect(screen.getByRole('button', { name: 'Schedule call' })).toBeInTheDocument()
      act(() => { jest.advanceTimersByTime(new Date(2026, 1, 2, 14, 35).getTime() - Date.now()) })
      expect(screen.getByRole('button', { name: 'Log call' })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Use now' }))
      expect(screen.getByRole('button', { name: 'Log call now' })).toBeInTheDocument()
    })

    it('uses the submit time when no date has been selected', async () => {
      const onActivityCreated = jest.fn()
      const runGuardedMutation = jest.fn(<Result,>(operation: () => Promise<Result>) => operation())
      renderWithProviders(
        <InlineActivityComposer
          entityType="person"
          entityId="person-1"
          onActivityCreated={onActivityCreated}
          runGuardedMutation={runGuardedMutation}
        />,
      )

      const submitTime = new Date(2026, 0, 15, 12, 15, 24)
      jest.setSystemTime(submitTime)
      const description = screen.getByRole('textbox', { name: 'Description' })
      fireEvent.change(description, { target: { value: 'Spoke to the customer' } })
      fireEvent.keyDown(description, { key: 'Enter', ctrlKey: true })

      await waitFor(() => expect(onActivityCreated).toHaveBeenCalledTimes(1))
      expect(runGuardedMutation).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({
        status: 'done',
        occurredAt: submitTime.toISOString(),
        scheduledAt: null,
      }), expect.any(Function))
    })
  })

  it('refreshes once after a direct save even when the runner also reports success', async () => {
    const onActivityCreated = jest.fn()
    const runGuardedMutation = jest.fn(async <Result,>(
      operation: () => Promise<Result>,
      _payload?: Record<string, unknown>,
      onSuccess?: () => void | Promise<void>,
    ) => {
      const result = await operation()
      await onSuccess?.()
      return result
    })
    renderWithProviders(
      <InlineActivityComposer entityType="person" entityId="person-1"
        onActivityCreated={onActivityCreated} runGuardedMutation={runGuardedMutation} />,
    )
    fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), { target: { value: 'Spoke to the customer' } })
    fireEvent.click(screen.getByRole('button', { name: 'Log call now' }))

    await waitFor(() => expect(onActivityCreated).toHaveBeenCalledTimes(1))
    await act(async () => { await Promise.resolve() })
    expect(onActivityCreated).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['clears the submitted draft', null, null, ''],
    ['keeps a draft typed after the failure', 'A newer note', null, 'A newer note'],
    ['keeps a draft whose type changed after the failure', null, 'Email', 'Spoke to the customer'],
  ])('refreshes and %s when the conflict UI later retries a rejected save successfully', async (_label, typedAfterFailure, typeAfterFailure, expectedText) => {
    const onActivityCreated = jest.fn()
    let replayOnSuccess: (() => void | Promise<void>) | undefined
    const runGuardedMutation = jest.fn(async <Result,>(
      _operation: () => Promise<Result>,
      _payload?: Record<string, unknown>,
      onSuccess?: () => void | Promise<void>,
    ): Promise<Result> => {
      replayOnSuccess = onSuccess
      throw new Error('[internal] blocked by a mutation guard')
    })
    renderWithProviders(
      <InlineActivityComposer entityType="person" entityId="person-1"
        onActivityCreated={onActivityCreated} runGuardedMutation={runGuardedMutation} />,
    )
    fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), { target: { value: 'Spoke to the customer' } })
    fireEvent.click(screen.getByRole('button', { name: 'Log call now' }))
    await waitFor(() => expect(runGuardedMutation).toHaveBeenCalledTimes(1))
    await act(async () => { await Promise.resolve() })
    expect(onActivityCreated).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', { name: 'Description' })).toHaveValue('Spoke to the customer')
    if (typedAfterFailure) {
      fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), { target: { value: typedAfterFailure } })
    }
    if (typeAfterFailure) {
      fireEvent.click(screen.getByRole('button', { name: typeAfterFailure, exact: true }))
    }

    await act(async () => { await replayOnSuccess?.() })

    expect(onActivityCreated).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('textbox', { name: 'Description' })).toHaveValue(expectedText)
  })

  it.each([false, true])('saves a named task with its full description (canonical=%s)', async (useCanonicalInteractions) => {
    const onActivityCreated = jest.fn()
    renderWithProviders(<InlineActivityComposer entityType="person" entityId="person-1"
      useCanonicalInteractions={useCanonicalInteractions} onActivityCreated={onActivityCreated} />)
    fireEvent.click(screen.getByRole('button', { name: 'Task', exact: true }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), {
      target: { value: '  Call the customer about the offer\nKeep the pricing context  ' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Log task now' }))
    await waitFor(() => expect(onActivityCreated).toHaveBeenCalledTimes(1))
    expect(apiCallOrThrow).toHaveBeenCalledWith('/api/customers/interactions', expect.objectContaining({
      method: 'POST',
      body: expect.any(String),
    }))
    const payload = JSON.parse((apiCallOrThrow as jest.Mock).mock.calls[0][1].body)
    expect(payload).toMatchObject({
      interactionType: 'task', title: 'Call the customer about the offer',
      body: 'Call the customer about the offer\nKeep the pricing context', status: 'done', scheduledAt: null,
    })
    const task = mapInteractionRecordToTodoSummary({
      ...payload, id: 'saved-task', createdAt: new Date().toISOString(),
    })
    expect(buildTaskSubmitPayload({
      title: task.title, description: task.description,
      ...(useCanonicalInteractions ? { status: task.status } : { is_done: task.isDone }),
    }, (key, fallback) => fallback ?? key).base).toMatchObject({
      title: 'Call the customer about the offer',
      description: 'Call the customer about the offer\nKeep the pricing context', is_done: true,
    })
    expect(screen.getByRole('textbox', { name: 'Description' })).toHaveValue('')
  })

  it('bounds a generated task title without truncating its description', async () => {
    const onActivityCreated = jest.fn()
    const description = 'A'.repeat(240) + '\nAdditional context'
    renderWithProviders(<InlineActivityComposer entityType="person" entityId="person-1" onActivityCreated={onActivityCreated} />)
    fireEvent.click(screen.getByRole('button', { name: 'Task', exact: true }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), { target: { value: description } })
    fireEvent.click(screen.getByRole('button', { name: 'Log task now' }))
    await waitFor(() => expect(onActivityCreated).toHaveBeenCalledTimes(1))
    const payload = JSON.parse((apiCallOrThrow as jest.Mock).mock.calls[0][1].body)
    expect(payload.title).toBe('A'.repeat(200))
    expect(payload.body).toBe(description)
  })

  it('shows the MiniWeekCalendar by default (hideWeekPreview=false)', () => {
    renderWithProviders(
      <InlineActivityComposer entityType="person" entityId="person-1" />,
    )
    expect(screen.getByTestId('mini-week-calendar')).toBeInTheDocument()
    // Toggle button must expose "hide" action because the calendar is visible.
    expect(
      screen.getByRole('button', { name: /Hide week preview/i }),
    ).toBeInTheDocument()
  })

  it('forwards the host refresh key to the week preview so it follows changes made outside the composer (#9487)', () => {
    const { rerender } = renderWithProviders(
      <InlineActivityComposer entityType="deal" entityId="person-1" refreshKey={3} />,
    )
    expect(miniWeekCalendarMock.mock.calls.at(-1)?.[0].refreshKey).toBe(3)

    rerender(<InlineActivityComposer entityType="deal" entityId="person-1" refreshKey={4} />)
    expect(miniWeekCalendarMock.mock.calls.at(-1)?.[0].refreshKey).toBe(4)
  })

  it('toggles the week preview off and persists the choice under the per-entity-kind key', () => {
    renderWithProviders(
      <InlineActivityComposer entityType="person" entityId="person-1" />,
    )

    const hideBtn = screen.getByRole('button', { name: /Hide week preview/i })
    act(() => {
      fireEvent.click(hideBtn)
    })

    // After toggling, calendar is unmounted and the button flips to "show".
    expect(screen.queryByTestId('mini-week-calendar')).not.toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /Show week preview/i }),
    ).toBeInTheDocument()

    // Persistence goes through `usePersistedBooleanFlag` under the entity-type
    // keyed localStorage slot so the preference survives refreshes and follows
    // the user to other records of the same kind (company/person/deal).
    expect(localStorage.getItem('om:inline-composer:week-preview:person')).toBe(
      JSON.stringify('1'),
    )
  })

  it('stores the preference under a distinct key for each entity type', () => {
    const { rerender } = renderWithProviders(
      <InlineActivityComposer entityType="company" entityId="company-1" />,
    )
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: /Hide week preview/i }))
    })
    expect(localStorage.getItem('om:inline-composer:week-preview:company')).toBe(
      JSON.stringify('1'),
    )

    rerender(<InlineActivityComposer entityType="deal" entityId="deal-1" />)
    // The deal-keyed preference is independent from the company one.
    expect(localStorage.getItem('om:inline-composer:week-preview:deal')).toBeNull()
    expect(screen.getByTestId('mini-week-calendar')).toBeInTheDocument()
  })

  it('keeps the action and time summary in a wrapping footer at narrow widths (#8382)', () => {
    renderWithProviders(<InlineActivityComposer entityType="deal" entityId="deal-1" />)

    const footer = screen.getByRole('status').parentElement
    expect(footer).toContainElement(screen.getByRole('button', { name: 'Log call now' }))
    expect(footer).toHaveClass('flex-wrap')
  })
})

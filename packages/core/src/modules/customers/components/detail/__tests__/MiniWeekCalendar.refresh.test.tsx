/**
 * @jest-environment jsdom
 */
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import plDict from '../../../i18n/pl.json'
import { MiniWeekCalendar } from '../MiniWeekCalendar'

const readApiResultOrThrowMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrowMock(...args),
}))

function todayCall(title: string, status = 'planned', id = 'interaction-1') {
  const scheduledAt = new Date()
  scheduledAt.setHours(12, 0, 0, 0)
  return {
    id,
    interactionType: 'call',
    title,
    body: null,
    status,
    scheduledAt: scheduledAt.toISOString(),
    occurredAt: null,
    createdAt: scheduledAt.toISOString(),
    updatedAt: scheduledAt.toISOString(),
  }
}

describe('MiniWeekCalendar', () => {
  beforeEach(() => {
    readApiResultOrThrowMock.mockReset()
  })

  it.each([
    ['canceled', 'Canceled', true],
    ['done', 'Done', false],
    ['completed', 'Done', false],
  ])('labels a %s interaction alongside a planned interaction', async (status, label, strikesTitle) => {
    readApiResultOrThrowMock.mockResolvedValue({
      items: [todayCall('Pricing call', status), todayCall('Follow-up call', 'planned', 'interaction-2')],
    })

    renderWithProviders(<MiniWeekCalendar entityId="person-1" />)

    const terminalTitle = await screen.findByText('Pricing call')
    const plannedTitle = screen.getByText('Follow-up call')
    expect(terminalTitle.parentElement).toContainElement(screen.getByText(label))
    expect(plannedTitle.parentElement).not.toContainElement(screen.getByText(label))
    expect(terminalTitle.classList.contains('line-through')).toBe(strikesTitle)
    expect(plannedTitle).not.toHaveClass('line-through')
  })

  it('reloads the week when the host refresh key changes so a deleted activity leaves the strip (#9487)', async () => {
    readApiResultOrThrowMock.mockResolvedValue({ items: [todayCall('Pricing call')] })

    const { rerender } = renderWithProviders(<MiniWeekCalendar entityId="person-1" refreshKey={0} />)

    expect(await screen.findByText('Pricing call')).toBeInTheDocument()
    expect(readApiResultOrThrowMock).toHaveBeenCalledTimes(1)

    readApiResultOrThrowMock.mockResolvedValue({ items: [] })
    rerender(<MiniWeekCalendar entityId="person-1" refreshKey={1} />)

    await waitFor(() => expect(screen.queryByText('Pricing call')).not.toBeInTheDocument())
    expect(readApiResultOrThrowMock).toHaveBeenCalledTimes(2)
  })

  it('formats the week heading and event time using the app locale', async () => {
    readApiResultOrThrowMock.mockResolvedValue({ items: [todayCall('Pricing call')] })
    const month = new Date().toLocaleDateString('pl', { month: 'long', year: 'numeric' })

    renderWithProviders(<MiniWeekCalendar entityId="person-1" />, { locale: 'pl', dict: plDict })

    expect(screen.getByText(`Ten tydzień — ${month}`)).toBeInTheDocument()
    expect(await screen.findByText('Pricing call')).toBeInTheDocument()
    expect(screen.getByText('12:00')).toBeInTheDocument()
  })

  it('keeps the date action without promising availability while loading or after a failed refresh', async () => {
    readApiResultOrThrowMock.mockResolvedValueOnce({ items: [todayCall('Pricing call')] })
    const renderDayAction = () => <span>Use this date</span>
    const { rerender } = renderWithProviders(
      <MiniWeekCalendar entityId="person-1" renderDayAction={renderDayAction} refreshKey={0} />,
    )

    expect(screen.getByText('Use this date')).toBeInTheDocument()
    expect(screen.queryByText('Nothing scheduled for this day.')).not.toBeInTheDocument()
    expect(await screen.findByText('Pricing call')).toBeInTheDocument()

    readApiResultOrThrowMock.mockRejectedValueOnce(new Error('Interactions unavailable'))
    rerender(<MiniWeekCalendar entityId="person-1" renderDayAction={renderDayAction} refreshKey={1} />)
    await waitFor(() => expect(screen.queryByText('Pricing call')).not.toBeInTheDocument())
    expect(screen.getByText('Use this date')).toBeInTheDocument()
    expect(screen.queryByText('Nothing scheduled for this day.')).not.toBeInTheDocument()
  })

  it('keeps the agenda action and Schedule prefill on the same day across weeks', () => {
    const onSelectedDayChange = jest.fn()
    const renderDayAction = jest.fn((day: Date) => <span>{day.toDateString()}</span>)
    renderWithProviders(
      <MiniWeekCalendar entityId="" renderDayAction={renderDayAction} onSelectedDayChange={onSelectedDayChange} />,
    )

    const nextDay = new Date(renderDayAction.mock.calls[0][0])
    nextDay.setDate(nextDay.getDate() + 7)
    fireEvent.click(screen.getByRole('button', { name: 'Next week' }))
    expect(onSelectedDayChange).toHaveBeenLastCalledWith(nextDay)
    expect(renderDayAction).toHaveBeenLastCalledWith(nextDay)
    expect(screen.getByRole('button', { pressed: true })).toHaveTextContent(String(nextDay.getDate()))
  })

  it('does not reload while the host refresh key stays the same', async () => {
    readApiResultOrThrowMock.mockResolvedValue({ items: [todayCall('Pricing call')] })

    const { rerender } = renderWithProviders(<MiniWeekCalendar entityId="person-1" refreshKey={2} />)
    expect(await screen.findByText('Pricing call')).toBeInTheDocument()

    rerender(<MiniWeekCalendar entityId="person-1" refreshKey={2} />)

    expect(readApiResultOrThrowMock).toHaveBeenCalledTimes(1)
  })
})

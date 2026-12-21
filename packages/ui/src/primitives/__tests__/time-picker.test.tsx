/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import {
  HorizontalScrollRow,
  TimePicker,
  TimePickerSlot,
  TimePickerDurationChip,
  TimePickerStatusChip,
  formatDuration,
  type TimePickerValue,
} from '../time-picker'

function renderWithI18n(ui: React.ReactElement) {
  const utils = render(<I18nProvider locale="en" dict={{}}>{ui}</I18nProvider>)
  return {
    ...utils,
    rerender: (next: React.ReactElement) =>
      utils.rerender(<I18nProvider locale="en" dict={{}}>{next}</I18nProvider>),
  }
}

describe('formatDuration helper', () => {
  it('formats minutes under an hour', () => {
    expect(formatDuration(15)).toBe('15 min')
    expect(formatDuration(45)).toBe('45 min')
  })

  it('formats whole hours', () => {
    expect(formatDuration(60)).toBe('1 hour')
    expect(formatDuration(120)).toBe('2 hours')
    expect(formatDuration(720)).toBe('12 hours')
  })

  it('formats whole days', () => {
    expect(formatDuration(1440)).toBe('1 day')
    expect(formatDuration(2880)).toBe('2 days')
  })

  it('formats mixed hours and minutes', () => {
    expect(formatDuration(90)).toBe('1h 30m')
  })

  it('supports the long form when short=false', () => {
    expect(formatDuration(15, { short: false })).toBe('15 minutes')
    expect(formatDuration(60, { short: false })).toBe('1 hour')
    expect(formatDuration(120, { short: false })).toBe('2 hours')
  })

  it('handles zero and invalid values', () => {
    expect(formatDuration(0)).toBe('0 min')
    expect(formatDuration(-30)).toBe('0 min')
    expect(formatDuration(Number.NaN)).toBe('0 min')
  })
})

describe('TimePickerSlot atom', () => {
  it('renders 12h format by default with AM/PM suffix', () => {
    render(<TimePickerSlot value="13:30" onSelect={() => {}} />)
    expect(screen.getByText('01:30')).toBeInTheDocument()
    expect(screen.getByText('PM')).toBeInTheDocument()
  })

  it('renders 24h format when format="24h"', () => {
    const { container } = render(<TimePickerSlot value="13:30" format="24h" onSelect={() => {}} />)
    expect(container.textContent).toContain('13:30')
    expect(container.textContent).not.toContain('PM')
  })

  it('renders trailing check icon when selected', () => {
    const { container } = render(<TimePickerSlot value="10:00" selected onSelect={() => {}} />)
    const slot = container.querySelector('[data-slot="time-picker-slot"]')
    expect(slot).toHaveAttribute('data-state', 'active')
    expect(slot!.querySelectorAll('svg').length).toBeGreaterThan(0)
  })

  it('fires onSelect with the canonical value on click', () => {
    const onSelect = jest.fn()
    render(<TimePickerSlot value="10:00" onSelect={onSelect} />)
    fireEvent.click(screen.getByRole('button'))
    expect(onSelect).toHaveBeenCalledWith('10:00')
  })

  it('does not fire onSelect when disabled', () => {
    const onSelect = jest.fn()
    render(<TimePickerSlot value="10:00" disabled onSelect={onSelect} />)
    fireEvent.click(screen.getByRole('button'))
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('renders rightText when provided', () => {
    render(<TimePickerSlot value="10:00" rightText="11:00" onSelect={() => {}} />)
    expect(screen.getAllByText('10:00').length).toBeGreaterThan(0)
    expect(screen.getByText('11:00')).toBeInTheDocument()
  })
})

describe('TimePickerDurationChip atom', () => {
  it('renders default state with formatted label', () => {
    render(<TimePickerDurationChip value={30} onSelect={() => {}} />)
    expect(screen.getByText('30 min')).toBeInTheDocument()
  })

  it('renders custom label when provided', () => {
    render(<TimePickerDurationChip value={30} label="Half hour" onSelect={() => {}} />)
    expect(screen.getByText('Half hour')).toBeInTheDocument()
  })

  it('renders leading check icon when selected', () => {
    const { container } = render(<TimePickerDurationChip value={30} selected onSelect={() => {}} />)
    const chip = container.querySelector('[data-slot="time-picker-duration-chip"]')
    expect(chip).toHaveAttribute('data-state', 'active')
    expect(chip!.querySelectorAll('svg').length).toBeGreaterThan(0)
  })

  it('fires onSelect with numeric value on click', () => {
    const onSelect = jest.fn()
    render(<TimePickerDurationChip value={45} onSelect={onSelect} />)
    fireEvent.click(screen.getByRole('button'))
    expect(onSelect).toHaveBeenCalledWith(45)
  })

  it('does not fire onSelect when disabled', () => {
    const onSelect = jest.fn()
    render(<TimePickerDurationChip value={45} disabled onSelect={onSelect} />)
    fireEvent.click(screen.getByRole('button'))
    expect(onSelect).not.toHaveBeenCalled()
  })
})

describe('TimePickerStatusChip atom', () => {
  it('renders the default label for each variant', () => {
    const { rerender } = render(<TimePickerStatusChip variant="available" />)
    expect(screen.getByText('Available')).toBeInTheDocument()
    rerender(<TimePickerStatusChip variant="busy" />)
    expect(screen.getByText('Busy')).toBeInTheDocument()
    rerender(<TimePickerStatusChip variant="in-meeting" />)
    expect(screen.getByText('In meeting')).toBeInTheDocument()
    rerender(<TimePickerStatusChip variant="offline" />)
    expect(screen.getByText('Offline')).toBeInTheDocument()
  })

  it('marks the chip selected and exposes data-variant', () => {
    const { container } = render(
      <TimePickerStatusChip variant="busy" selected onSelect={() => {}} />,
    )
    const chip = container.querySelector('[data-slot="time-picker-status-chip"]')
    expect(chip).toHaveAttribute('data-state', 'selected')
    expect(chip).toHaveAttribute('data-variant', 'busy')
  })

  it('fires onSelect with the variant on click', () => {
    const onSelect = jest.fn()
    render(<TimePickerStatusChip variant="in-meeting" onSelect={onSelect} />)
    fireEvent.click(screen.getByRole('button'))
    expect(onSelect).toHaveBeenCalledWith('in-meeting')
  })

  it('does not fire onSelect when disabled', () => {
    const onSelect = jest.fn()
    render(<TimePickerStatusChip variant="offline" disabled onSelect={onSelect} />)
    fireEvent.click(screen.getByRole('button'))
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('respects a custom icon override', () => {
    const { container } = render(
      <TimePickerStatusChip variant="available" icon={<span data-testid="custom-icon" />} />,
    )
    expect(container.querySelector('[data-testid="custom-icon"]')).not.toBeNull()
  })
})

describe('TimePicker composition (inline mode)', () => {
  function Harness({
    initial,
    ...rest
  }: { initial?: TimePickerValue } & Omit<React.ComponentProps<typeof TimePicker>, 'value' | 'onChange'>) {
    const [value, setValue] = React.useState<TimePickerValue>(initial ?? null)
    return <TimePicker value={value} onChange={setValue} {...rest} />
  }

  it('auto-generates slots from startTime/endTime/intervalMinutes', () => {
    const { container } = renderWithI18n(<Harness startTime="09:00" endTime="10:00" intervalMinutes={30} />)
    const slots = container.querySelectorAll('[data-slot="time-picker-slot"]')
    expect(slots).toHaveLength(3) // 09:00, 09:30, 10:00
  })

  it('explicit slots prop overrides generation', () => {
    const { container } = renderWithI18n(<Harness slots={['08:00', '12:00']} />)
    const slots = container.querySelectorAll('[data-slot="time-picker-slot"]')
    expect(slots).toHaveLength(2)
  })

  it('does not render duration row when durations prop is omitted', () => {
    const { container } = renderWithI18n(<Harness slots={['09:00']} />)
    expect(container.querySelectorAll('[data-slot="time-picker-duration-chip"]').length).toBe(0)
  })

  it('renders duration row and highlights active duration', () => {
    const onDurationChange = jest.fn()
    const { container } = renderWithI18n(
      <Harness
        slots={['09:00']}
        durations={[{ value: 15 }, { value: 30 }, { value: 60 }]}
        activeDuration={30}
        onDurationChange={onDurationChange}
      />,
    )
    const chips = container.querySelectorAll('[data-slot="time-picker-duration-chip"]')
    expect(chips.length).toBe(3)
    const active = container.querySelector('[data-slot="time-picker-duration-chip"][data-state="active"]')
    expect(active).not.toBeNull()
    expect(active!.textContent).toContain('30 min')
    fireEvent.click(chips[0])
    expect(onDurationChange).toHaveBeenCalledWith(15)
  })

  it('renders status row with custom statusLabel and fires onStatusChange', () => {
    const onStatusChange = jest.fn()
    const { container } = renderWithI18n(
      <Harness
        slots={['09:00']}
        statuses={[{ variant: 'available' }, { variant: 'busy' }]}
        statusLabel="Pick your status"
        onStatusChange={onStatusChange}
      />,
    )
    const row = container.querySelector('[data-slot="time-picker-status-row"]')
    expect(row).not.toBeNull()
    expect(within(row as HTMLElement).getByText('Pick your status')).toBeInTheDocument()
    const busyChip = within(row as HTMLElement).getByText('Busy').closest('button')!
    fireEvent.click(busyChip)
    expect(onStatusChange).toHaveBeenCalledWith('busy')
  })

  it('shows header with placeholder text when value is null', () => {
    const { container } = renderWithI18n(
      <Harness slots={['09:00']} headerPlaceholder="Pick a time..." />,
    )
    const header = container.querySelector('[data-slot="time-picker-header"]')
    expect(header).not.toBeNull()
    expect(header!.textContent).toContain('Pick a time...')
  })

  it('shows formatted current time in header when value is set', () => {
    const { container } = renderWithI18n(<Harness initial="10:30" slots={['10:00', '10:30']} />)
    const header = container.querySelector('[data-slot="time-picker-header"]')
    expect(header!.textContent).toContain('10:30')
    expect(header!.textContent).toContain('AM')
  })

  it('hides header when showHeader=false', () => {
    const { container } = renderWithI18n(<Harness slots={['09:00']} showHeader={false} />)
    expect(container.querySelector('[data-slot="time-picker-header"]')).toBeNull()
  })

  it('hides footer when showFooter=false', () => {
    const { container } = renderWithI18n(<Harness slots={['09:00']} showFooter={false} />)
    expect(container.querySelector('[data-slot="time-picker-footer"]')).toBeNull()
  })

  it('Apply button fires onApply with current value', () => {
    const onApply = jest.fn()
    renderWithI18n(<Harness initial="09:30" slots={['09:30']} onApply={onApply} />)
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(onApply).toHaveBeenCalledWith('09:30')
  })

  it('Cancel button fires onCancel in inline mode (no value revert)', () => {
    const onCancel = jest.fn()
    renderWithI18n(<Harness initial="09:30" slots={['09:30']} onCancel={onCancel} />)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalled()
  })

  it('clicking a slot updates the value', () => {
    const onChange = jest.fn()
    renderWithI18n(
      <TimePicker
        value="09:00"
        onChange={onChange}
        slots={['09:00', '09:30', '10:00']}
      />,
    )
    fireEvent.click(screen.getAllByRole('button')[2]) // 0=close? no — no onClose given. 0=09:00 slot
    // Be explicit: pick by label text rather than index.
    const tenAm = screen.getAllByRole('button').find((btn) => btn.textContent?.includes('10:00') && btn.textContent?.includes('AM'))
    expect(tenAm).toBeDefined()
    fireEvent.click(tenAm!)
    expect(onChange).toHaveBeenCalledWith('10:00')
  })

  it('disables all sub-components when disabled=true', () => {
    const { container } = renderWithI18n(
      <Harness
        slots={['09:00', '09:30']}
        durations={[{ value: 30 }]}
        statuses={[{ variant: 'available' }]}
        disabled
      />,
    )
    container.querySelectorAll<HTMLButtonElement>('button[disabled]')
    const slotButtons = container.querySelectorAll<HTMLButtonElement>('[data-slot="time-picker-slot"]')
    slotButtons.forEach((btn) => expect(btn).toBeDisabled())
    const durationChip = container.querySelector<HTMLButtonElement>('[data-slot="time-picker-duration-chip"]')
    expect(durationChip).toBeDisabled()
    const statusChip = container.querySelector<HTMLButtonElement>('[data-slot="time-picker-status-chip"]')
    expect(statusChip).toBeDisabled()
  })

  it('Arrow Down moves focus to next slot, Arrow Up moves back', () => {
    const { container } = renderWithI18n(<Harness slots={['09:00', '09:30', '10:00']} />)
    const slots = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-slot="time-picker-slot"]'))
    slots[0].focus()
    fireEvent.keyDown(slots[0], { key: 'ArrowDown' })
    expect(document.activeElement).toBe(slots[1])
    fireEvent.keyDown(slots[1], { key: 'ArrowDown' })
    expect(document.activeElement).toBe(slots[2])
    fireEvent.keyDown(slots[2], { key: 'ArrowUp' })
    expect(document.activeElement).toBe(slots[1])
  })

  it('renders legacyFooterActions as link-style buttons', () => {
    const onNow = jest.fn()
    const onClear = jest.fn()
    renderWithI18n(
      <Harness
        slots={['09:00']}
        legacyFooterActions={[
          { label: 'Now', onClick: onNow, variant: 'link' },
          { label: 'Clear', onClick: onClear, variant: 'muted' },
        ]}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Now' }))
    expect(onNow).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(onClear).toHaveBeenCalled()
  })

  it('shows close button only when onClose is provided', () => {
    const onClose = jest.fn()
    const { container, rerender } = renderWithI18n(<Harness slots={['09:00']} />)
    expect(container.querySelector('[data-slot="time-picker-close"]')).toBeNull()
    rerender(<Harness slots={['09:00']} onClose={onClose} />)
    fireEvent.click(container.querySelector('[data-slot="time-picker-close"]')!)
    expect(onClose).toHaveBeenCalled()
  })

  it('falls back to default placeholder when none provided', () => {
    const { container } = renderWithI18n(<TimePicker slots={['09:00']} />)
    expect(container.querySelector('[data-slot="time-picker-header"]')!.textContent).toContain('Pick a time')
  })
})

describe('TimePicker controlled vs uncontrolled', () => {
  it('uncontrolled defaultValue is used as initial slot selection', () => {
    const { container } = renderWithI18n(
      <TimePicker defaultValue="10:00" slots={['09:30', '10:00']} />,
    )
    const slots = container.querySelectorAll('[data-slot="time-picker-slot"]')
    expect(slots[1]).toHaveAttribute('data-state', 'active')
  })

  it('controlled value drives selection regardless of internal state', () => {
    const { container, rerender } = renderWithI18n(
      <TimePicker value="09:30" onChange={() => {}} slots={['09:30', '10:00']} />,
    )
    let slots = container.querySelectorAll('[data-slot="time-picker-slot"]')
    expect(slots[0]).toHaveAttribute('data-state', 'active')
    rerender(<TimePicker value="10:00" onChange={() => {}} slots={['09:30', '10:00']} />)
    slots = container.querySelectorAll('[data-slot="time-picker-slot"]')
    expect(slots[1]).toHaveAttribute('data-state', 'active')
  })

  it('uncontrolled defaultActiveDuration drives duration highlight', () => {
    const { container } = renderWithI18n(
      <TimePicker
        slots={['09:00']}
        durations={[{ value: 15 }, { value: 30 }]}
        defaultActiveDuration={30}
      />,
    )
    const chips = container.querySelectorAll('[data-slot="time-picker-duration-chip"]')
    expect(chips[0]).toHaveAttribute('data-state', 'default')
    expect(chips[1]).toHaveAttribute('data-state', 'active')
  })
})

describe('TimePicker scrolls the selected slot into view', () => {
  const SLOT_HEIGHT = 36
  const LIST_HEIGHT = 280
  const scrollTops = new WeakMap<Element, number>()
  const restores: Array<() => void> = []

  function isSlotList(element: Element) {
    return element.getAttribute('data-slot') === 'time-picker-slots'
  }

  const ENTER_ANIMATION_SCALE = 0.95

  function slotIndexIn(element: HTMLElement) {
    const list = element.closest('[data-slot="time-picker-slots"]')
    if (element.getAttribute('data-slot') !== 'time-picker-slot' || !list) return -1
    return Array.from(list.querySelectorAll('[data-slot="time-picker-slot"]')).indexOf(element)
  }

  beforeEach(() => {
    const offsetTopSpy = jest
      .spyOn(HTMLElement.prototype, 'offsetTop', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return Math.max(0, slotIndexIn(this)) * SLOT_HEIGHT
      })
    const offsetHeightSpy = jest
      .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return slotIndexIn(this) === -1 ? 0 : SLOT_HEIGHT
      })
    const rectSpy = jest
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (isSlotList(this)) return { top: 0, height: LIST_HEIGHT * ENTER_ANIMATION_SCALE } as DOMRect
        const index = slotIndexIn(this)
        if (index === -1) return { top: 0, height: 0 } as DOMRect
        const list = this.closest('[data-slot="time-picker-slots"]') as Element
        const layoutTop = index * SLOT_HEIGHT - (scrollTops.get(list) ?? 0)
        return {
          top: layoutTop * ENTER_ANIMATION_SCALE,
          height: SLOT_HEIGHT * ENTER_ANIMATION_SCALE,
        } as DOMRect
      })
    const heightSpy = jest
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return isSlotList(this) ? LIST_HEIGHT : 0
      })
    const originalScrollTop = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
    Object.defineProperty(Element.prototype, 'scrollTop', {
      configurable: true,
      get(this: Element) {
        return scrollTops.get(this) ?? 0
      },
      set(this: Element, next: number) {
        scrollTops.set(this, next)
      },
    })
    restores.push(() => {
      offsetTopSpy.mockRestore()
      offsetHeightSpy.mockRestore()
      rectSpy.mockRestore()
      heightSpy.mockRestore()
      if (originalScrollTop) Object.defineProperty(Element.prototype, 'scrollTop', originalScrollTop)
    })
  })

  afterEach(() => {
    while (restores.length) restores.pop()?.()
  })

  function slotListIn(root: ParentNode) {
    const list = root.querySelector('[data-slot="time-picker-slots"]')
    if (!list) throw new Error('[internal] slot list not rendered')
    return list as HTMLElement
  }

  const centredScrollTop = (index: number) => index * SLOT_HEIGHT - (LIST_HEIGHT - SLOT_HEIGHT) / 2

  it('centres the selected slot of a full-day 15-minute list when the popover opens', () => {
    renderWithI18n(
      <TimePicker
        value="10:00"
        onChange={() => {}}
        startTime="00:00"
        endTime="23:45"
        intervalMinutes={15}
        trigger={<button type="button">open</button>}
        defaultOpen
      />,
    )
    const list = slotListIn(document)
    expect(list.querySelectorAll('[data-slot="time-picker-slot"]')).toHaveLength(96)
    expect(list.scrollTop).toBe(centredScrollTop(40))
  })

  it('centres the last slot of the day while the popover enter animation scales the content', () => {
    renderWithI18n(
      <TimePicker
        value="23:45"
        onChange={() => {}}
        startTime="00:00"
        endTime="23:45"
        intervalMinutes={15}
        trigger={<button type="button">open</button>}
        defaultOpen
      />,
    )
    const list = slotListIn(document)
    expect(list.querySelectorAll('[data-slot="time-picker-slot"]')).toHaveLength(96)
    expect(list.scrollTop).toBe(centredScrollTop(95))
  })

  it('keeps the user scroll position when the parent re-renders with a new inline slots array', () => {
    const renderPicker = () => (
      <TimePicker
        value="10:00"
        onChange={() => {}}
        slots={Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, '0')}:00`)}
      />
    )
    const { container, rerender } = renderWithI18n(renderPicker())
    const list = slotListIn(container)
    expect(list.scrollTop).toBe(centredScrollTop(10))
    list.scrollTop = 0
    rerender(renderPicker())
    expect(list.scrollTop).toBe(0)
  })

  it('keeps the list at the top when no value is set', () => {
    const { container } = renderWithI18n(
      <TimePicker startTime="00:00" endTime="23:45" intervalMinutes={15} />,
    )
    expect(slotListIn(container).scrollTop).toBe(0)
  })

  it('keeps the list at the top when the value is off the slot grid', () => {
    const { container } = renderWithI18n(
      <TimePicker defaultValue="10:07" startTime="00:00" endTime="23:45" intervalMinutes={15} />,
    )
    expect(slotListIn(container).scrollTop).toBe(0)
  })

  it('does not move the list when the selected slot is already visible', () => {
    const { container } = renderWithI18n(
      <TimePicker defaultValue="10:00" startTime="00:00" endTime="23:45" intervalMinutes={15} />,
    )
    const list = slotListIn(container)
    const initial = list.scrollTop
    const slots = list.querySelectorAll('[data-slot="time-picker-slot"]')
    fireEvent.click(slots[41])
    expect(slots[41]).toHaveAttribute('data-state', 'active')
    expect(list.scrollTop).toBe(initial)
  })

  it('scrolls to a controlled value that changes to an off-screen slot', () => {
    const { container, rerender } = renderWithI18n(
      <TimePicker value="01:00" onChange={() => {}} startTime="00:00" endTime="23:45" intervalMinutes={15} />,
    )
    const list = slotListIn(container)
    expect(list.scrollTop).toBe(0)
    rerender(
      <TimePicker value="18:00" onChange={() => {}} startTime="00:00" endTime="23:45" intervalMinutes={15} />,
    )
    expect(list.scrollTop).toBe(centredScrollTop(72))
  })

  it('scrolls to the selection even when the picker is disabled', () => {
    const { container } = renderWithI18n(
      <TimePicker defaultValue="10:00" disabled startTime="00:00" endTime="23:45" intervalMinutes={15} />,
    )
    expect(slotListIn(container).scrollTop).toBe(centredScrollTop(40))
  })
})

describe('TimePicker portaled scrolling', () => {
  it.each(['wheel', 'touchmove'])('keeps %s events away from the document scroll lock without cancelling scrolling', (eventType) => {
    renderWithI18n(<TimePicker defaultOpen trigger={<button type="button">Open times</button>} />)
    const list = document.querySelector('[data-slot="time-picker-slots"]')
    expect(list).not.toBeNull()
    const documentScrollLock = jest.fn((event: Event) => event.preventDefault())
    document.addEventListener(eventType, documentScrollLock)
    try {
      const event = new Event(eventType, { bubbles: true, cancelable: true })
      fireEvent(list!, event)
      expect(documentScrollLock).not.toHaveBeenCalled()
      expect(event.defaultPrevented).toBe(false)
    } finally {
      document.removeEventListener(eventType, documentScrollLock)
    }
  })
})

describe('TimePicker popover modality', () => {
  function renderOpenPicker(popoverModal?: boolean) {
    renderWithI18n(
      <div>
        <p data-testid="page-content">Page behind the picker</p>
        <TimePicker
          value="10:00"
          onChange={() => {}}
          trigger={<button type="button">open</button>}
          defaultOpen
          popoverModal={popoverModal}
        />
      </div>,
    )
  }

  it('leaves the page around a plain form picker interactive by default', () => {
    renderOpenPicker()
    expect(screen.getByTestId('page-content').closest('[aria-hidden="true"]')).toBeNull()
  })

  it('renders a modal popover when opted in, so a dialog scroll lock does not trap the slot list', () => {
    renderOpenPicker(true)
    expect(screen.getByTestId('page-content').closest('[aria-hidden="true"]')).not.toBeNull()
  })
})

describe('HorizontalScrollRow', () => {
  function overflow(group: HTMLElement, scrollWidth: number, clientWidth: number) {
    Object.defineProperty(group, 'scrollWidth', { configurable: true, value: scrollWidth })
    Object.defineProperty(group, 'clientWidth', { configurable: true, value: clientWidth })
  }

  it('shows the scroll arrow when the content outgrows the row after mount', () => {
    const { rerender } = render(
      <HorizontalScrollRow ariaLabel="Chips">
        <button type="button">Stage</button>
      </HorizontalScrollRow>,
    )
    const group = screen.getByRole('group', { name: 'Chips' })
    expect(screen.queryByRole('button', { name: 'Scroll right' })).toBeNull()

    overflow(group, 600, 300)
    rerender(
      <HorizontalScrollRow ariaLabel="Chips">
        <button type="button">Stage: a much longer value</button>
      </HorizontalScrollRow>,
    )

    expect(screen.getByRole('button', { name: 'Scroll right' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Scroll left' })).toBeNull()
  })

  it('paints the edge gradient by default and drops it on request', () => {
    const { container, rerender } = render(
      <HorizontalScrollRow ariaLabel="Chips">
        <button type="button">Stage</button>
      </HorizontalScrollRow>,
    )
    const group = screen.getByRole('group', { name: 'Chips' })
    overflow(group, 600, 300)
    fireEvent.scroll(group)
    expect(container.querySelector('.bg-gradient-to-l')).not.toBeNull()

    rerender(
      <HorizontalScrollRow ariaLabel="Chips" edgeFade={false}>
        <button type="button">Stage</button>
      </HorizontalScrollRow>,
    )
    expect(container.querySelector('.bg-gradient-to-l')).toBeNull()
    expect(screen.getByRole('button', { name: 'Scroll right' })).toBeTruthy()
  })

  it('keeps its arrows in a local stacking context so they never paint over a sticky header', () => {
    const { container } = render(
      <HorizontalScrollRow ariaLabel="Chips">
        <button type="button">Stage</button>
      </HorizontalScrollRow>,
    )

    expect(container.querySelector('[data-slot="time-picker-scroll-row"]')?.className).toContain('isolate')
  })
})

describe('TimePicker typed entry', () => {
  function Harness({ initial = null, ...props }: { initial?: TimePickerValue } & Partial<React.ComponentProps<typeof TimePicker>>) {
    const [value, setValue] = React.useState<TimePickerValue>(initial)
    return (
      <>
        <TimePicker value={value} onChange={setValue} allowTypedEntry {...props} />
        <output data-testid="value">{value ?? 'none'}</output>
      </>
    )
  }

  function typeAndEnter(text: string) {
    const input = screen.getByRole('textbox', { name: 'Type a time' })
    fireEvent.change(input, { target: { value: text } })
    fireEvent.keyDown(input, { key: 'Enter' })
    return input
  }

  it('renders no text field unless allowTypedEntry is set', () => {
    renderWithI18n(<TimePicker value={null} onChange={() => {}} />)
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  })

  it.each([
    ['1445', '14:45'],
    ['14:45', '14:45'],
    ['9.05', '09:05'],
    ['945', '09:45'],
    ['7', '07:00'],
    ['2:45 PM', '14:45'],
    ['2pm', '14:00'],
    ['12:05 a.m.', '00:05'],
    ['12 PM', '12:00'],
  ])('commits %s as %s through the same path as a slot click', (typed, expected) => {
    renderWithI18n(<Harness />)
    typeAndEnter(typed)
    expect(screen.getByTestId('value')).toHaveTextContent(expected)
  })

  it.each(['25:00', '2460', '14:60', '13pm', '0am', 'abc', '', '12345'])(
    'rejects %p, keeps the current value and flags the field',
    (typed) => {
      renderWithI18n(<Harness initial="10:30" />)
      const input = typeAndEnter(typed)
      expect(screen.getByTestId('value')).toHaveTextContent('10:30')
      expect(input).toHaveAttribute('aria-invalid', 'true')
      expect(screen.getByRole('alert')).toHaveTextContent('Enter a time such as 14:45 or 2:45 PM')
    },
  )

  it('commits a valid entry when the field loses focus', () => {
    renderWithI18n(<Harness />)
    const input = screen.getByRole('textbox', { name: 'Type a time' })
    fireEvent.change(input, { target: { value: '08:15' } })
    fireEvent.blur(input)
    expect(screen.getByTestId('value')).toHaveTextContent('08:15')
  })

  it('restores the formatted current value when an invalid entry loses focus', () => {
    renderWithI18n(<Harness initial="10:30" format="24h" />)
    const input = screen.getByRole('textbox', { name: 'Type a time' })
    fireEvent.change(input, { target: { value: 'nope' } })
    fireEvent.blur(input)
    expect(screen.getByTestId('value')).toHaveTextContent('10:30')
    expect(input).toHaveValue('10:30')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows the current value in the field using the picker format', () => {
    renderWithI18n(<Harness initial="14:45" />)
    expect(screen.getByRole('textbox', { name: 'Type a time' })).toHaveValue('02:45 PM')
  })

  it('does not apply the picker when plain Enter is pressed in the field', () => {
    const onApply = jest.fn()
    renderWithI18n(<Harness onApply={onApply} />)
    typeAndEnter('14:45')
    expect(onApply).not.toHaveBeenCalled()
  })

  it.each([
    ['Ctrl', { ctrlKey: true }],
    ['Cmd', { metaKey: true }],
  ])('commits and applies the typed time on %s+Enter', (_label, modifier) => {
    const onApply = jest.fn()
    const onOpenChange = jest.fn()
    renderWithI18n(
      <Harness
        initial="10:30"
        onApply={onApply}
        onOpenChange={onOpenChange}
        trigger={<button type="button">open</button>}
        defaultOpen
      />,
    )
    const input = screen.getByRole('textbox', { name: 'Type a time' })
    fireEvent.change(input, { target: { value: '1445' } })
    fireEvent.keyDown(input, { key: 'Enter', ...modifier })
    expect(onApply).toHaveBeenCalledTimes(1)
    expect(onApply).toHaveBeenCalledWith('14:45')
    expect(screen.getByTestId('value')).toHaveTextContent('14:45')
    expect(onOpenChange).toHaveBeenLastCalledWith(false)
  })

  it('applies the current value on Ctrl+Enter when nothing was typed', () => {
    const onApply = jest.fn()
    renderWithI18n(<Harness initial="10:30" onApply={onApply} />)
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Type a time' }), { key: 'Enter', ctrlKey: true })
    expect(onApply).toHaveBeenCalledTimes(1)
    expect(onApply).toHaveBeenCalledWith('10:30')
  })

  it('keeps the picker open and flags the field on Ctrl+Enter with an invalid time', () => {
    const onApply = jest.fn()
    const onOpenChange = jest.fn()
    renderWithI18n(
      <Harness
        initial="10:30"
        onApply={onApply}
        onOpenChange={onOpenChange}
        trigger={<button type="button">open</button>}
        defaultOpen
      />,
    )
    const input = screen.getByRole('textbox', { name: 'Type a time' })
    fireEvent.change(input, { target: { value: '25:00' } })
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    expect(onApply).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(screen.getByTestId('value')).toHaveTextContent('10:30')
    expect(screen.getByRole('textbox', { name: 'Type a time' })).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a time such as 14:45 or 2:45 PM')
  })
})

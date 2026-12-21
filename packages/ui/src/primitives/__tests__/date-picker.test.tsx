import * as React from 'react'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { pl } from 'date-fns/locale/pl'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { DatePicker } from '../date-picker'
import { DatePicker as LegacyDatePicker } from '../../backend/inputs/DatePicker'
import { DateTimePicker as LegacyDateTimePicker } from '../../backend/inputs/DateTimePicker'

function renderWithI18n(ui: React.ReactElement, locale = 'en') {
  return render(<I18nProvider locale={locale} dict={{}}>{ui}</I18nProvider>)
}

function getTrigger(): HTMLElement {
  const trigger = document.querySelector('[data-slot="date-picker-trigger"]')
  if (!trigger) throw new Error('DatePicker trigger not found')
  return trigger as HTMLElement
}

async function openPopover() {
  await act(async () => {
    fireEvent.click(getTrigger())
  })
}

describe('DatePicker primitive', () => {
  it('renders the placeholder when value is null', () => {
    renderWithI18n(<DatePicker value={null} onChange={() => {}} placeholder="Pick a date" />)
    expect(screen.getByText('Pick a date')).toBeInTheDocument()
  })

  it('renders the formatted value when value is provided', () => {
    renderWithI18n(<DatePicker value={new Date(2026, 4, 9)} onChange={() => {}} />)
    expect(screen.getByText('May 9, 2026')).toBeInTheDocument()
  })

  it('uses a custom display format when supplied', () => {
    renderWithI18n(
      <DatePicker value={new Date(2026, 4, 9)} onChange={() => {}} displayFormat="yyyy-MM-dd" />,
    )
    expect(screen.getByText('2026-05-09')).toBeInTheDocument()
  })

  it('opens the popover and renders the calendar grid on trigger click', async () => {
    renderWithI18n(<DatePicker value={null} onChange={() => {}} placeholder="Pick" />)
    await openPopover()
    expect(screen.getByRole('grid')).toBeInTheDocument()
  })

  it('renders Apply and Cancel buttons in the default footer', async () => {
    renderWithI18n(<DatePicker value={null} onChange={() => {}} />)
    await openPopover()
    expect(screen.getByRole('button', { name: 'Apply' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
  })

  it('renders Today and Clear links when footer="today-clear"', async () => {
    renderWithI18n(<DatePicker value={null} onChange={() => {}} footer="today-clear" />)
    await openPopover()
    expect(screen.getByRole('button', { name: 'Today' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Clear' })).toBeInTheDocument()
  })

  it('hides the Today button when showTodayButton=false', async () => {
    renderWithI18n(
      <DatePicker
        value={null}
        onChange={() => {}}
        footer="today-clear"
        showTodayButton={false}
      />,
    )
    await openPopover()
    expect(screen.queryByRole('button', { name: 'Today' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Clear' })).toBeInTheDocument()
  })

  it('hides the Clear button when showClearButton=false', async () => {
    renderWithI18n(
      <DatePicker
        value={null}
        onChange={() => {}}
        footer="today-clear"
        showClearButton={false}
      />,
    )
    await openPopover()
    expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Today' })).toBeInTheDocument()
  })

  it('renders no footer when footer="none"', async () => {
    renderWithI18n(<DatePicker value={null} onChange={() => {}} footer="none" />)
    await openPopover()
    expect(screen.queryByRole('button', { name: 'Apply' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Today' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument()
  })

  it('blocks open when disabled', () => {
    renderWithI18n(<DatePicker value={null} onChange={() => {}} disabled />)
    const trigger = getTrigger()
    expect(trigger).toBeDisabled()
    expect(screen.queryByRole('grid')).not.toBeInTheDocument()
  })

  it('commits today and closes when Today is clicked', async () => {
    const onChange = jest.fn()
    renderWithI18n(<DatePicker value={null} onChange={onChange} footer="today-clear" />)
    await openPopover()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    })
    expect(onChange).toHaveBeenCalledTimes(1)
    const committed = onChange.mock.calls[0][0] as Date
    expect(committed).toBeInstanceOf(Date)
    expect(committed.getHours()).toBe(0)
    expect(committed.getMinutes()).toBe(0)
  })

  it('commits the supplied today instead of the browser clock when Today is clicked', async () => {
    const onChange = jest.fn()
    renderWithI18n(
      <DatePicker value={null} onChange={onChange} footer="today-clear" today={new Date(2030, 1, 14, 17, 45)} />,
    )
    await openPopover()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    })
    const committed = onChange.mock.calls[0][0] as Date
    expect([committed.getFullYear(), committed.getMonth(), committed.getDate()]).toEqual([2030, 1, 14])
    expect([committed.getHours(), committed.getMinutes()]).toEqual([0, 0])
  })

  it('keeps the time of the supplied today when withTime is set', async () => {
    const onChange = jest.fn()
    renderWithI18n(
      <DatePicker value={null} onChange={onChange} footer="today-clear" withTime today={new Date(2030, 1, 14, 17, 45)} />,
    )
    await openPopover()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    })
    const committed = onChange.mock.calls[0][0] as Date
    expect([committed.getDate(), committed.getHours(), committed.getMinutes()]).toEqual([14, 17, 45])
  })

  it('opens on the month of the supplied today and highlights that day', async () => {
    renderWithI18n(<DatePicker value={null} onChange={() => {}} today={new Date(2030, 1, 14)} />)
    await openPopover()
    expect(screen.getByText('February 2030')).toBeInTheDocument()
    const todayCell = document.querySelector('[data-today="true"]')
    expect(todayCell).not.toBeNull()
    expect(todayCell?.textContent).toBe('14')
  })

  describe('Today action with minDate/maxDate', () => {
    it('disables Today and keeps Clear usable when today is before minDate', async () => {
      const onChange = jest.fn()
      renderWithI18n(
        <DatePicker
          value={new Date(2030, 1, 20)}
          onChange={onChange}
          footer="today-clear"
          today={new Date(2030, 1, 14, 12, 0)}
          minDate={new Date(2030, 1, 15, 0, 0)}
        />,
      )
      await openPopover()
      const todayButton = screen.getByRole('button', { name: 'Today' })
      expect(todayButton).toBeDisabled()
      await act(async () => {
        fireEvent.click(todayButton)
      })
      expect(onChange).not.toHaveBeenCalled()
      const clearButton = screen.getByRole('button', { name: 'Clear' })
      expect(clearButton).toBeEnabled()
      await act(async () => {
        fireEvent.click(clearButton)
      })
      expect(onChange).toHaveBeenCalledWith(null)
    })

    it('disables Today when today is after maxDate', async () => {
      const onChange = jest.fn()
      renderWithI18n(
        <DatePicker
          value={new Date(2030, 1, 10)}
          onChange={onChange}
          footer="today-clear"
          today={new Date(2030, 1, 14, 0, 0)}
          maxDate={new Date(2030, 1, 13, 23, 59)}
        />,
      )
      await openPopover()
      const todayButton = screen.getByRole('button', { name: 'Today' })
      expect(todayButton).toBeDisabled()
      await act(async () => {
        fireEvent.click(todayButton)
      })
      expect(onChange).not.toHaveBeenCalled()
    })

    it('enables Today on the exact minDate calendar day regardless of time of day', async () => {
      const onChange = jest.fn()
      renderWithI18n(
        <DatePicker
          value={null}
          onChange={onChange}
          footer="today-clear"
          today={new Date(2030, 1, 14, 0, 0)}
          minDate={new Date(2030, 1, 14, 23, 59)}
        />,
      )
      await openPopover()
      const todayButton = screen.getByRole('button', { name: 'Today' })
      expect(todayButton).toBeEnabled()
      await act(async () => {
        fireEvent.click(todayButton)
      })
      const committed = onChange.mock.calls[0][0] as Date
      expect([committed.getFullYear(), committed.getMonth(), committed.getDate()]).toEqual([2030, 1, 14])
      expect([committed.getHours(), committed.getMinutes()]).toEqual([0, 0])
    })

    it('enables Today on the exact maxDate calendar day regardless of time of day', async () => {
      const onChange = jest.fn()
      renderWithI18n(
        <DatePicker
          value={null}
          onChange={onChange}
          footer="today-clear"
          today={new Date(2030, 1, 14, 23, 59)}
          maxDate={new Date(2030, 1, 14, 0, 0)}
        />,
      )
      await openPopover()
      const todayButton = screen.getByRole('button', { name: 'Today' })
      expect(todayButton).toBeEnabled()
      await act(async () => {
        fireEvent.click(todayButton)
      })
      const committed = onChange.mock.calls[0][0] as Date
      expect([committed.getFullYear(), committed.getMonth(), committed.getDate()]).toEqual([2030, 1, 14])
      expect([committed.getHours(), committed.getMinutes()]).toEqual([0, 0])
    })

    it('disables Today with default browser clock when minDate is in the future or maxDate is in the past', async () => {
      const { unmount } = renderWithI18n(
        <DatePicker value={null} onChange={() => {}} footer="today-clear" minDate={new Date(2099, 0, 1)} />,
      )
      await openPopover()
      expect(screen.getByRole('button', { name: 'Today' })).toBeDisabled()
      unmount()

      renderWithI18n(
        <DatePicker value={null} onChange={() => {}} footer="today-clear" maxDate={new Date(2000, 0, 1)} />,
      )
      await openPopover()
      expect(screen.getByRole('button', { name: 'Today' })).toBeDisabled()
    })

    it('disables Today with withTime when the supplied today day is out of range', async () => {
      const onChange = jest.fn()
      renderWithI18n(
        <DatePicker
          value={null}
          onChange={onChange}
          footer="today-clear"
          withTime
          today={new Date(2030, 1, 14, 17, 45)}
          maxDate={new Date(2030, 1, 13, 23, 59)}
        />,
      )
      await openPopover()
      expect(screen.getByRole('button', { name: 'Today' })).toBeDisabled()
    })
  })

  it('commits null when Clear is clicked', async () => {
    const onChange = jest.fn()
    renderWithI18n(
      <DatePicker value={new Date(2026, 4, 9)} onChange={onChange} footer="today-clear" />,
    )
    await openPopover()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    })
    expect(onChange).toHaveBeenCalledWith(null)
  })

  it('does not commit when Cancel is clicked in apply-cancel mode', async () => {
    const onChange = jest.fn()
    renderWithI18n(<DatePicker value={null} onChange={onChange} />)
    await openPopover()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    })
    expect(onChange).not.toHaveBeenCalled()
  })

  describe('unapplied draft in apply-cancel mode (#9093)', () => {
    const MAY_9 = new Date(2026, 4, 9)
    const MAY_15 = new Date(2026, 4, 15)

    async function pickDay(day: string) {
      const grid = screen.getByRole('grid')
      const cell = within(grid).getByText(day).closest('button')
      if (!cell) throw new Error(`Day ${day} button not found`)
      await act(async () => {
        fireEvent.click(cell)
      })
    }

    async function waitForDismissListeners() {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    }

    function renderWithOutsideTarget(ui: React.ReactElement) {
      return renderWithI18n(
        <div>
          {ui}
          <button type="button">Outside</button>
        </div>,
      )
    }

    async function mousePress(target: HTMLElement) {
      await act(async () => {
        fireEvent.pointerDown(target, { button: 0 })
        fireEvent.mouseDown(target, { button: 0 })
        target.focus()
        fireEvent.pointerUp(target, { button: 0 })
        fireEvent.mouseUp(target, { button: 0 })
        fireEvent.click(target, { button: 0 })
      })
    }

    const dismissals: Array<[string, () => Promise<void>]> = [
      ['pressing outside the popover', () => mousePress(screen.getByRole('button', { name: 'Outside' }))],
      [
        'moving focus out of the popover',
        async () => {
          await act(async () => {
            screen.getByRole('button', { name: 'Outside' }).focus()
          })
        },
      ],
      ['clicking the trigger', () => mousePress(getTrigger())],
    ]

    describe.each([
      ['default (no dismissBehavior)', undefined],
      ['dismissBehavior="discard"', 'discard' as const],
    ])('%s keeps the apply-only contract', (_label, dismissBehavior) => {
      it.each(dismissals)('does not call onChange when closed by %s', async (_how, dismiss) => {
        const onChange = jest.fn()
        renderWithOutsideTarget(
          <DatePicker value={MAY_9} onChange={onChange} dismissBehavior={dismissBehavior} />,
        )
        await openPopover()
        await waitForDismissListeners()
        await pickDay('15')
        await dismiss()
        expect(screen.queryByRole('grid')).not.toBeInTheDocument()
        expect(onChange).not.toHaveBeenCalled()
      })

      it('still commits the picked day on Apply', async () => {
        const onChange = jest.fn()
        renderWithOutsideTarget(
          <DatePicker value={MAY_9} onChange={onChange} dismissBehavior={dismissBehavior} />,
        )
        await openPopover()
        await pickDay('15')
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
        })
        expect(onChange).toHaveBeenCalledTimes(1)
        expect(onChange.mock.calls[0][0]).toEqual(MAY_15)
      })
    })

    describe('dismissBehavior="commit"', () => {
      it.each(dismissals)('commits the picked day exactly once when closed by %s', async (_how, dismiss) => {
        const onChange = jest.fn()
        renderWithOutsideTarget(<DatePicker value={MAY_9} onChange={onChange} dismissBehavior="commit" />)
        await openPopover()
        await waitForDismissListeners()
        await pickDay('15')
        expect(onChange).not.toHaveBeenCalled()
        await dismiss()
        expect(screen.queryByRole('grid')).not.toBeInTheDocument()
        expect(onChange).toHaveBeenCalledTimes(1)
        expect(onChange.mock.calls[0][0]).toEqual(MAY_15)
      })

      it('submits the picked day when the host form is saved without pressing Apply', async () => {
        const submitted: Array<Date | null> = []
        function Host() {
          const valueRef = React.useRef<Date | null>(MAY_9)
          const [value, setValue] = React.useState<Date | null>(MAY_9)
          return (
            <form
              onSubmit={(event) => {
                event.preventDefault()
                submitted.push(valueRef.current)
              }}
            >
              <DatePicker
                value={value}
                dismissBehavior="commit"
                onChange={(next) => {
                  valueRef.current = next
                  setValue(next)
                }}
              />
              <button type="submit">Save</button>
            </form>
          )
        }
        renderWithI18n(<Host />)
        await openPopover()
        await waitForDismissListeners()
        await pickDay('15')
        await mousePress(screen.getByRole('button', { name: 'Save' }))
        expect(submitted).toEqual([MAY_15])
      })

      it('does not call onChange on dismiss when no day was picked', async () => {
        const onChange = jest.fn()
        renderWithOutsideTarget(<DatePicker value={MAY_9} onChange={onChange} dismissBehavior="commit" />)
        await openPopover()
        await waitForDismissListeners()
        await act(async () => {
          screen.getByRole('button', { name: 'Outside' }).focus()
        })
        expect(screen.queryByRole('grid')).not.toBeInTheDocument()
        expect(onChange).not.toHaveBeenCalled()
      })

      it('discards the picked day when the popover is closed with Escape', async () => {
        const onChange = jest.fn()
        renderWithOutsideTarget(<DatePicker value={MAY_9} onChange={onChange} dismissBehavior="commit" />)
        await openPopover()
        await waitForDismissListeners()
        await pickDay('15')
        await act(async () => {
          fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
        })
        expect(screen.queryByRole('grid')).not.toBeInTheDocument()
        expect(onChange).not.toHaveBeenCalled()
      })

      it('discards the picked day when Cancel is clicked', async () => {
        const onChange = jest.fn()
        renderWithOutsideTarget(<DatePicker value={MAY_9} onChange={onChange} dismissBehavior="commit" />)
        await openPopover()
        await pickDay('15')
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
        })
        expect(onChange).not.toHaveBeenCalled()
      })
    })

    it('keeps the picked day when the host re-renders with an equal but new Date instance', async () => {
      const onChange = jest.fn()
      const { rerender } = renderWithI18n(<DatePicker value={new Date(MAY_9)} onChange={onChange} />)
      await openPopover()
      await pickDay('15')
      rerender(
        <I18nProvider locale="en" dict={{}}>
          <DatePicker value={new Date(MAY_9)} onChange={onChange} />
        </I18nProvider>,
      )
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      })
      expect(onChange).toHaveBeenCalledTimes(1)
      expect(onChange.mock.calls[0][0]).toEqual(MAY_15)
    })
  })

  it('renders the time input when withTime=true', async () => {
    renderWithI18n(<DatePicker value={new Date(2026, 4, 9, 10, 30)} onChange={() => {}} withTime />)
    expect(screen.getByText('May 9, 2026, 10:30 AM')).toBeInTheDocument()
    await openPopover()
    expect(screen.getByLabelText('Hour')).toBeInTheDocument()
    expect(screen.getByLabelText('Minute')).toBeInTheDocument()
  })

  it('forwards aria-label to the trigger', () => {
    renderWithI18n(
      <DatePicker value={null} onChange={() => {}} aria-label="Birthday" />,
    )
    expect(screen.getByRole('button', { name: 'Birthday' })).toBeInTheDocument()
  })

  it('selected day cell paints primary fill and forces button transparent (regression)', async () => {
    renderWithI18n(<DatePicker value={new Date(2026, 4, 9)} onChange={() => {}} footer="none" />)
    await openPopover()
    // react-day-picker v9 applies `selected` className to the day `<td>` cell, not
    // the inner `<button>`. The button defaults (hover/focus-visible bg) would
    // otherwise paint over the cell's primary fill, so we force the button to
    // render transparent on selected cells.
    const selectedCells = Array.from(document.querySelectorAll('td.\\!bg-primary')) as HTMLElement[]
    expect(selectedCells.length).toBeGreaterThan(0)
    const cellClassName = selectedCells[0].className
    expect(cellClassName).toMatch(/!bg-primary/)
    // The td-level rule that neutralises the button's bg/hover/focus paint.
    expect(cellClassName).toMatch(/\[&_button\]:!bg-transparent/)
    expect(cellClassName).toMatch(/\[&_button:hover\]:!bg-transparent/)
    expect(cellClassName).toMatch(/\[&_button:focus-visible\]:!bg-transparent/)
    // No `ring-2` overlay on the default day_button class (replaced by bg-accent
    // on focus-visible so selected days don't get a ring-on-top). Target a day cell
    // button specifically (not month-nav buttons which still use ring styling).
    const dayCellButton = selectedCells[0].querySelector('button')
    if (dayCellButton) {
      expect(dayCellButton.className).not.toMatch(/focus-visible:ring-2/)
    }
  })

  it('toggles the month/year grid when the caption label is clicked', async () => {
    renderWithI18n(<DatePicker value={new Date(2026, 5, 9)} onChange={() => {}} footer="none" />)
    await openPopover()
    // Day grid is visible initially.
    expect(screen.getByRole('grid')).toBeInTheDocument()
    const captionLabel = screen.getByRole('button', {
      name: /June 2026 – open month and year navigation/,
    })
    await act(async () => {
      fireEvent.click(captionLabel)
    })
    // Month grid replaces the day grid; all 12 short month labels are shown.
    expect(screen.queryByRole('grid')).not.toBeInTheDocument()
    for (const label of ['Jan', 'Feb', 'Mar', 'Dec']) {
      expect(screen.getByRole('button', { name: label })).toBeInTheDocument()
    }
  })

  it('jumps to the chosen month and returns to day selection from the grid', async () => {
    renderWithI18n(<DatePicker value={new Date(2026, 5, 9)} onChange={() => {}} footer="none" />)
    await openPopover()
    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: /June 2026 – open month and year navigation/ }),
      )
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Jan' }))
    })
    // Back to the day view, now showing the selected month.
    expect(screen.getByRole('grid')).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /January 2026 – open month and year navigation/ }),
    ).toBeInTheDocument()
  })

  it('navigates years inside the month grid without leaving it', async () => {
    renderWithI18n(<DatePicker value={new Date(2026, 5, 9)} onChange={() => {}} footer="none" />)
    await openPopover()
    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: /June 2026 – open month and year navigation/ }),
      )
    })
    expect(screen.getByRole('button', { name: /2026 – back to day selection/ })).toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Go to next year: 2027' }))
    })
    expect(screen.getByRole('button', { name: /2027 – back to day selection/ })).toBeInTheDocument()
    // Still in the grid, no day grid yet.
    expect(screen.queryByRole('grid')).not.toBeInTheDocument()
  })

  it('opens on the month of the selected value, not the current month (regression)', async () => {
    // A value far from any plausible "today" so the assertion stays deterministic.
    // react-day-picker v10 derives the initial month from `month`/`defaultMonth`
    // (falling back to today) and ignores `selected`, so DatePicker must pass
    // `defaultMonth` or the selected day is never rendered.
    renderWithI18n(<DatePicker value={new Date(2020, 0, 15)} onChange={() => {}} footer="none" />)
    await openPopover()
    const selectedCell = document.querySelector('td[data-selected="true"]')
    expect(selectedCell).not.toBeNull()
    expect((selectedCell as HTMLElement).className).toMatch(/!bg-primary/)
  })
})

describe('DatePicker calendar under a non-English locale', () => {
  async function openPolishCalendar() {
    renderWithI18n(
      <DatePicker value={new Date(2026, 0, 15)} onChange={() => {}} locale={pl} />,
    )
    await openPopover()
  }

  it('names the month in the standalone form, not the genitive one used inside a date', async () => {
    await openPolishCalendar()
    expect(screen.getByText(/styczeń 2026/)).toBeInTheDocument()
    expect(screen.queryByText(/stycznia 2026/)).not.toBeInTheDocument()
  })

  it('labels the month navigation buttons with the standalone month form', async () => {
    await openPolishCalendar()
    const navLabels = screen
      .getAllByRole('button')
      .map((button) => button.getAttribute('aria-label') ?? '')
      .filter((label) => /^Go to (previous|next) month: /.test(label))
    expect(navLabels).toEqual([
      'Go to previous month: grudzień 2025',
      'Go to next month: luty 2026',
    ])
  })

  // 2025-12-29 is a Monday and 2025-12-28 the Sunday before it, so the first cell of the
  // January 2026 grid says which day the calendar treats as the start of the week.
  it('starts the week on the day the locale starts it on', async () => {
    await openPolishCalendar()
    expect(screen.getAllByRole('gridcell')[0]).toHaveAttribute('data-day', '2025-12-29')
  })

  it('starts the week on Monday when no formatting locale or first day is configured', async () => {
    renderWithI18n(<DatePicker value={new Date(2026, 0, 15)} onChange={() => {}} />)
    await openPopover()
    expect(screen.getAllByRole('gridcell')[0]).toHaveAttribute('data-day', '2025-12-29')
  })

  // A call site that forgets to thread a `locale` prop is exactly the #5942 bug: without
  // this fallback the picker silently renders English/Sunday-first for every tenant that
  // does not explicitly pass one. `date-picker.tsx` must default to the active app locale
  // so future call sites cannot regress the same way.
  it('falls back to the app locale when no explicit locale prop is passed', async () => {
    renderWithI18n(<DatePicker value={new Date(2026, 0, 15)} onChange={() => {}} />, 'pl')
    await openPopover()
    expect(screen.getByText(/styczeń 2026/)).toBeInTheDocument()
    expect(screen.getAllByRole('gridcell')[0]).toHaveAttribute('data-day', '2025-12-29')
  })
})

describe('DatePicker backwards-compat shims', () => {
  it('backend/inputs/DatePicker defaults to the Figma-aligned Apply/Cancel footer', async () => {
    renderWithI18n(<LegacyDatePicker value={null} onChange={() => {}} />)
    await act(async () => {
      fireEvent.click(getTrigger())
    })
    expect(screen.getByRole('button', { name: 'Apply' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
  })

  it('backend/inputs/DatePicker still honours explicit footer="today-clear"', async () => {
    renderWithI18n(<LegacyDatePicker value={null} onChange={() => {}} footer="today-clear" />)
    await act(async () => {
      fireEvent.click(getTrigger())
    })
    expect(screen.getByRole('button', { name: 'Today' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Clear' })).toBeInTheDocument()
  })

  it('backend/inputs/DateTimePicker renders the time input', async () => {
    renderWithI18n(
      <LegacyDateTimePicker value={new Date(2026, 4, 9, 10, 30)} onChange={() => {}} />,
    )
    expect(screen.getByText('May 9, 2026, 10:30 AM')).toBeInTheDocument()
    await act(async () => {
      fireEvent.click(getTrigger())
    })
    expect(screen.getByLabelText('Hour')).toBeInTheDocument()
    expect(screen.getByLabelText('Minute')).toBeInTheDocument()
  })

  it('backend/inputs/DateTimePicker defaults to the Figma-aligned Apply/Cancel footer', async () => {
    renderWithI18n(<LegacyDateTimePicker value={null} onChange={() => {}} />)
    await act(async () => {
      fireEvent.click(getTrigger())
    })
    expect(screen.getByRole('button', { name: 'Apply' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
  })
})

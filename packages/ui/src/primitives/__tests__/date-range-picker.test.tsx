import * as React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { enUS } from 'date-fns/locale/en-US'
import { DateRangePicker } from '../date-range-picker'
import { defaultDateRangePresets } from '../date-picker-helpers'

function renderWithI18n(ui: React.ReactElement) {
  return render(<I18nProvider locale="en" dict={{}}>{ui}</I18nProvider>)
}

function getTrigger(): HTMLElement {
  const trigger = document.querySelector('[data-slot="date-range-picker-trigger"]')
  if (!trigger) throw new Error('DateRangePicker trigger not found')
  return trigger as HTMLElement
}

async function openPopover() {
  await act(async () => {
    fireEvent.click(getTrigger())
  })
}

describe('DateRangePicker primitive', () => {
  it('renders the placeholder when value is null', () => {
    renderWithI18n(<DateRangePicker value={null} onChange={() => {}} placeholder="Pick a range" />)
    expect(screen.getByText('Pick a range')).toBeInTheDocument()
  })

  it('renders the formatted range when value is provided', () => {
    renderWithI18n(
      <DateRangePicker
        value={{ start: new Date(2026, 4, 1), end: new Date(2026, 4, 9) }}
        onChange={() => {}}
      />,
    )
    expect(screen.getByText('May 1, 2026 – May 9, 2026')).toBeInTheDocument()
  })

  it('opens the popover and renders two month grids by default', async () => {
    renderWithI18n(<DateRangePicker value={null} onChange={() => {}} />)
    await openPopover()
    expect(screen.getAllByRole('grid')).toHaveLength(2)
  })

  it('renders one month grid when numberOfMonths={1}', async () => {
    renderWithI18n(<DateRangePicker value={null} onChange={() => {}} numberOfMonths={1} />)
    await openPopover()
    expect(screen.getAllByRole('grid')).toHaveLength(1)
  })

  it('renders the preset sidebar with default 8 presets (Figma 446:7412)', async () => {
    renderWithI18n(<DateRangePicker value={null} onChange={() => {}} />)
    await openPopover()
    const sidebar = document.querySelector('[data-slot="date-range-presets"]')
    expect(sidebar).toBeInTheDocument()
    const buttons = sidebar!.querySelectorAll('button')
    expect(buttons.length).toBe(8)
  })

  it('hides the preset sidebar when showPresets={false}', async () => {
    renderWithI18n(<DateRangePicker value={null} onChange={() => {}} showPresets={false} />)
    await openPopover()
    expect(document.querySelector('[data-slot="date-range-presets"]')).toBeNull()
  })

  it('renders Apply and Cancel buttons in the footer by default', async () => {
    renderWithI18n(<DateRangePicker value={null} onChange={() => {}} />)
    await openPopover()
    expect(screen.getByRole('button', { name: 'Apply' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
  })

  it('does not render footer when withFooter={false}', async () => {
    renderWithI18n(<DateRangePicker value={null} onChange={() => {}} withFooter={false} />)
    await openPopover()
    expect(screen.queryByRole('button', { name: 'Apply' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
  })

  it('Cancel reverts the draft and does not call onChange', async () => {
    const onChange = jest.fn()
    renderWithI18n(<DateRangePicker value={null} onChange={onChange} />)
    await openPopover()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('clicking a preset stages a draft range matching the preset', async () => {
    const onChange = jest.fn()
    renderWithI18n(<DateRangePicker value={null} onChange={onChange} />)
    await openPopover()
    const sidebar = document.querySelector('[data-slot="date-range-presets"]')
    expect(sidebar).toBeInTheDocument()
    const todayPreset = Array.from(sidebar!.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'today')
      || Array.from(sidebar!.querySelectorAll('button'))[0]
    expect(todayPreset).toBeDefined()
    await act(async () => {
      fireEvent.click(todayPreset!)
    })
    // withFooter=true means draft is staged, not committed yet
    expect(onChange).not.toHaveBeenCalled()
    // Apply commits the staged preset range
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    })
    expect(onChange).toHaveBeenCalledTimes(1)
    const committed = onChange.mock.calls[0][0]
    expect(committed).toMatchObject({ start: expect.any(Date), end: expect.any(Date) })
  })

  it('blocks open when disabled', () => {
    renderWithI18n(<DateRangePicker value={null} onChange={() => {}} disabled />)
    const trigger = getTrigger()
    expect(trigger).toBeDisabled()
    expect(screen.queryByRole('grid')).not.toBeInTheDocument()
  })

  it('forwards aria-label to the trigger', () => {
    renderWithI18n(
      <DateRangePicker value={null} onChange={() => {}} aria-label="Date filter" />,
    )
    expect(screen.getByRole('button', { name: 'Date filter' })).toBeInTheDocument()
  })

  describe('today prop', () => {
    const TODAY = new Date(2030, 1, 14, 17, 45)

    it('opens on the month of the supplied today and highlights that day', async () => {
      renderWithI18n(<DateRangePicker value={null} onChange={() => {}} today={TODAY} />)
      await openPopover()
      expect(screen.getByText('February 2030')).toBeInTheDocument()
      expect(screen.getByText('March 2030')).toBeInTheDocument()
      const todayCell = document.querySelector('[data-today="true"]')
      expect(todayCell).not.toBeNull()
      expect(todayCell?.textContent).toBe('14')
    })

    it('resolves default presets against the supplied today instead of the browser clock', async () => {
      const onChange = jest.fn()
      renderWithI18n(<DateRangePicker value={null} onChange={onChange} today={TODAY} />)
      await openPopover()
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'today' }))
      })
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      })
      expect(onChange).toHaveBeenCalledTimes(1)
      const todayRange = onChange.mock.calls[0][0]
      expect([todayRange.start.getFullYear(), todayRange.start.getMonth(), todayRange.start.getDate()]).toEqual([2030, 1, 14])
      expect([todayRange.start.getHours(), todayRange.start.getMinutes(), todayRange.start.getSeconds()]).toEqual([0, 0, 0])
      expect([todayRange.end.getFullYear(), todayRange.end.getMonth(), todayRange.end.getDate()]).toEqual([2030, 1, 14])
      expect([todayRange.end.getHours(), todayRange.end.getMinutes(), todayRange.end.getSeconds()]).toEqual([23, 59, 59])

      onChange.mockClear()
      await openPopover()
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'last 7 days' }))
      })
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      })
      expect(onChange).toHaveBeenCalledTimes(1)
      const last7Range = onChange.mock.calls[0][0]
      expect([last7Range.start.getFullYear(), last7Range.start.getMonth(), last7Range.start.getDate()]).toEqual([2030, 1, 8])
      expect([last7Range.end.getFullYear(), last7Range.end.getMonth(), last7Range.end.getDate()]).toEqual([2030, 1, 14])
    })

    it('forwards the supplied instant to custom presets and passes undefined when omitted', async () => {
      const customRange = jest.fn((ref?: Date) => {
        const base = ref ?? new Date(2026, 0, 1)
        return { start: base, end: base }
      })
      const presets = [{ id: 'custom', labelKey: 'custom', range: customRange }]
      const onChange = jest.fn()
      const { rerender } = renderWithI18n(
        <DateRangePicker value={null} onChange={onChange} presets={presets} today={TODAY} withFooter={false} />,
      )
      await openPopover()
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'custom' }))
      })
      expect(customRange).toHaveBeenCalledWith(TODAY)
      expect(onChange).toHaveBeenCalledWith({ start: TODAY, end: TODAY })

      customRange.mockClear()
      rerender(
        <I18nProvider locale="en" dict={{}}>
          <DateRangePicker value={null} onChange={onChange} presets={presets} withFooter={false} />
        </I18nProvider>,
      )
      await openPopover()
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'custom' }))
      })
      expect(customRange).toHaveBeenCalledWith(undefined)
    })

    it('stages a Polish-formatted preset range and standalone month headers from today', async () => {
      render(
        <I18nProvider locale="pl" dict={{}}>
          <DateRangePicker value={null} onChange={() => {}} today={new Date(2030, 0, 14, 12, 0)} />
        </I18nProvider>,
      )
      await openPopover()
      expect(screen.getByText('styczeń 2030')).toBeInTheDocument()
      expect(screen.getByText('luty 2030')).toBeInTheDocument()
      expect(document.querySelector('[data-today="true"]')?.textContent).toBe('14')
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'today' }))
      })
      expect(screen.getByText('Range: 14 sty 2030 – 14 sty 2030')).toBeInTheDocument()
    })
  })
})

describe('defaultDateRangePresets()', () => {
  it('returns 8 presets (Figma 446:7412)', () => {
    const presets = defaultDateRangePresets()
    expect(presets).toHaveLength(8)
  })

  it('exposes preset id, labelKey, and a callable range function', () => {
    const presets = defaultDateRangePresets()
    for (const preset of presets) {
      expect(typeof preset.id).toBe('string')
      expect(typeof preset.labelKey).toBe('string')
      expect(preset.labelKey).toMatch(/^ui\.dateRangePicker\.presets\./)
      expect(typeof preset.range).toBe('function')
      const range = preset.range()
      expect(range.start).toBeInstanceOf(Date)
      expect(range.end).toBeInstanceOf(Date)
      expect(range.end.getTime()).toBeGreaterThanOrEqual(range.start.getTime())
    }
  })

  it('includes the canonical Figma preset ids', () => {
    const presets = defaultDateRangePresets()
    const ids = presets.map((p) => p.id)
    expect(ids).toEqual([
      'today',
      'last_7_days',
      'last_30_days',
      'last_3_months',
      'last_12_months',
      'month_to_date',
      'year_to_date',
      'all_time',
    ])
  })

  it('today preset returns a range that contains the current date', () => {
    const presets = defaultDateRangePresets()
    const today = presets.find((p) => p.id === 'today')
    expect(today).toBeDefined()
    const range = today!.range()
    const now = Date.now()
    expect(range.start.getTime()).toBeLessThanOrEqual(now)
    expect(range.end.getTime()).toBeGreaterThanOrEqual(now)
  })
})

describe('DateRangePicker under a non-English app locale', () => {
  function renderInLocale(ui: React.ReactElement, locale: string) {
    return render(<I18nProvider locale={locale} dict={{}}>{ui}</I18nProvider>)
  }

  function firstGridDay(): Date {
    const iso = screen.getAllByRole('gridcell')[0].getAttribute('data-day')
    if (!iso) throw new Error('first grid cell has no data-day')
    const [year, month, day] = iso.split('-').map(Number)
    return new Date(year, month - 1, day)
  }

  // #6852: the range picker never resolved the app locale, so list filters rendered an
  // English, Sunday-first calendar and an English footer range on a Polish interface.
  it('follows the app locale when no explicit locale prop is passed', async () => {
    renderInLocale(
      <DateRangePicker
        value={{ start: new Date(2026, 11, 10), end: new Date(2027, 0, 15) }}
        onChange={() => {}}
      />,
      'pl',
    )
    expect(getTrigger()).toHaveTextContent('10 gru 2026 – 15 sty 2027')
    await openPopover()
    expect(firstGridDay().getDay()).toBe(1)
    const navLabels = screen
      .getAllByRole('button')
      .map((button) => button.getAttribute('aria-label') ?? '')
      .filter((label) => /^Go to (previous|next) month: /.test(label))
    expect(navLabels).toHaveLength(2)
    navLabels.forEach((label) => expect(label).not.toMatch(/January|February|March|April|May|June|July|August|September|October|November|December/))
    expect(screen.getByText('Range: 10 gru 2026 – 15 sty 2027')).toBeInTheDocument()
  })

  it('keeps an explicit locale prop over the app locale', async () => {
    renderInLocale(
      <DateRangePicker
        value={{ start: new Date(2026, 4, 1), end: new Date(2026, 4, 9) }}
        onChange={() => {}}
        locale={enUS}
      />,
      'pl',
    )
    expect(getTrigger()).toHaveTextContent('May 1, 2026 – May 9, 2026')
    await openPopover()
    expect(firstGridDay().getDay()).toBe(1)
  })
})

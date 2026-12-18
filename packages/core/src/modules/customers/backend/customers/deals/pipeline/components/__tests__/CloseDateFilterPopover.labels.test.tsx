/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import en from '../../../../../../i18n/en.json'
import pl from '../../../../../../i18n/pl.json'
import de from '../../../../../../i18n/de.json'
import es from '../../../../../../i18n/es.json'
import ko from '../../../../../../i18n/ko.json'

type Dictionary = Record<string, string>
type Params = Record<string, string | number>

let activeDictionary: Dictionary = en

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useLocale: () => 'en',
  useT: () => (key: string, params?: Params) => {
    const template = activeDictionary[key]
    if (template === undefined) return key
    if (!params) return template
    return template.replace(/\{(\w+)\}/g, (match, name: string) =>
      name in params ? String(params[name]) : match,
    )
  },
}))

import { CloseDateFilterPopover } from '../CloseDateFilterPopover'

const CHIP_LABEL_KEY = 'customers.deals.kanban.filter.closeDate'
const CLOSE_BUTTON_KEY = 'customers.deals.kanban.filter.close'
const ANY_KEY = 'customers.deals.kanban.filter.any'
const FROM_LABEL_KEY = 'customers.deals.kanban.filter.fromLabel'
const TO_LABEL_KEY = 'customers.deals.kanban.filter.to'
const RANGE_SET_KEY = 'customers.deals.kanban.filter.dateRange.applied'
const PRESET_KEY = 'customers.deals.kanban.filter.preset.next30'

const RENDERED_KEYS = [
  CHIP_LABEL_KEY,
  CLOSE_BUTTON_KEY,
  ANY_KEY,
  FROM_LABEL_KEY,
  TO_LABEL_KEY,
  RANGE_SET_KEY,
  PRESET_KEY,
]

function openPopover(dictionary: Dictionary) {
  activeDictionary = dictionary
  render(<CloseDateFilterPopover value={{ from: null, to: null }} onApply={jest.fn()} />)
  fireEvent.click(
    screen.getByRole('button', {
      name: `${dictionary[CHIP_LABEL_KEY]}: ${dictionary[ANY_KEY]}`,
    }),
  )
}

describe('CloseDateFilterPopover labels', () => {
  const locales: Array<[string, Dictionary]> = [
    ['en', en],
    ['pl', pl],
    ['de', de],
    ['es', es],
    ['ko', ko],
  ]

  it.each(locales)('%s: defines every label the popover renders', (_locale, dictionary) => {
    for (const key of RENDERED_KEYS) {
      expect(typeof dictionary[key]).toBe('string')
      expect(dictionary[key].trim().length).toBeGreaterThan(0)
    }
  })

  it.each(locales)('%s: labels the chip with the close date and the X button with the close action', async (_locale, dictionary) => {
    openPopover(dictionary)

    expect(await screen.findByRole('button', { name: dictionary[CLOSE_BUTTON_KEY] })).toBeInTheDocument()
  })

  it.each(locales.filter(([locale]) => locale !== 'en'))(
    '%s: keeps the close date noun apart from the close action verb',
    (_locale, dictionary) => {
      expect(dictionary[CHIP_LABEL_KEY]).not.toBe(dictionary[CLOSE_BUTTON_KEY])
    },
  )

  it.each(locales)('%s: labels both date inputs from the dictionary', async (_locale, dictionary) => {
    openPopover(dictionary)

    expect(await screen.findByLabelText(dictionary[FROM_LABEL_KEY])).toHaveAttribute('type', 'date')
    expect(screen.getByLabelText(dictionary[TO_LABEL_KEY])).toHaveAttribute('type', 'date')
  })

  it.each(locales)('%s: translates the footer once a preset is selected', async (_locale, dictionary) => {
    openPopover(dictionary)

    const preset = await screen.findByRole('button', { name: dictionary[PRESET_KEY] })
    expect(screen.queryByText(dictionary[RANGE_SET_KEY])).not.toBeInTheDocument()

    fireEvent.click(preset)

    expect(screen.getByText(dictionary[RANGE_SET_KEY])).toBeInTheDocument()
  })
})

describe('CloseDateFilterPopover draft actions', () => {
  const initialRange = { from: '2026-12-01', to: '2027-03-01' }

  function openRange(dictionary: Dictionary = pl) {
    activeDictionary = dictionary
    const onApply = jest.fn()
    render(<CloseDateFilterPopover value={initialRange} onApply={onApply} />)
    fireEvent.click(screen.getByRole('button'))
    return onApply
  }

  it.each([['pl', pl], ['en', en]] as Array<[string, Dictionary]>)(
    '%s: clears only the draft until Apply is pressed',
    (_locale, dictionary) => {
      const onApply = openRange(dictionary)
      fireEvent.click(screen.getByRole('button', { name: dictionary['customers.deals.kanban.filter.clear'] }))
      expect(screen.getByLabelText(dictionary[FROM_LABEL_KEY])).toHaveValue('')
      expect(screen.getByLabelText(dictionary[TO_LABEL_KEY])).toHaveValue('')
      expect(onApply).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: dictionary['customers.deals.kanban.filter.apply'] }))
      expect(onApply).toHaveBeenCalledWith({ from: null, to: null })
    },
  )

  it('cancels draft edits and restores applied calendar dates when reopened', () => {
    const onApply = openRange()
    fireEvent.change(screen.getByLabelText(pl[FROM_LABEL_KEY]), { target: { value: '2026-12-15' } })
    fireEvent.click(screen.getByRole('button', { name: pl['customers.deals.kanban.filter.cancel'] }))
    expect(onApply).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByLabelText(pl[FROM_LABEL_KEY])).toHaveValue(initialRange.from)
    expect(screen.getByLabelText(pl[TO_LABEL_KEY])).toHaveValue(initialRange.to)
  })

  it.each(['ctrlKey', 'metaKey'])('applies unchanged calendar dates with %s+Enter', (modifier) => {
    const onApply = openRange()
    fireEvent.keyDown(screen.getByLabelText(pl[FROM_LABEL_KEY]), { key: 'Enter', [modifier]: true })
    expect(onApply).toHaveBeenCalledTimes(1)
    expect(onApply).toHaveBeenCalledWith(initialRange)
    expect(screen.queryByLabelText(pl[FROM_LABEL_KEY])).not.toBeInTheDocument()
  })

  it('dismisses with Escape without applying the draft', () => {
    const onApply = openRange()
    const from = screen.getByLabelText(pl[FROM_LABEL_KEY])
    fireEvent.change(from, { target: { value: '2027-01-01' } })
    fireEvent.keyDown(from, { key: 'Escape' })
    expect(onApply).not.toHaveBeenCalled()
    expect(screen.queryByLabelText(pl[FROM_LABEL_KEY])).not.toBeInTheDocument()
  })
})

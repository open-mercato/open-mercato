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

it('keeps the range summary and clear action stacked beside the footer buttons', () => {
  activeDictionary = pl
  render(<CloseDateFilterPopover value={{ from: '2026-12-01', to: '2027-03-01' }} onApply={jest.fn()} />)
  fireEvent.click(screen.getByRole('button'))
  const clear = screen.getByRole('button', { name: pl['customers.deals.kanban.filter.clear'] })
  expect(clear.closest('.flex-col')).toContainElement(screen.getByText(pl['customers.deals.kanban.filter.dateRange.applied']))
})

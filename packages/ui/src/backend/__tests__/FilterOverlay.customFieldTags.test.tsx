/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { FilterOverlay, type FilterDef } from '../FilterOverlay'
import { buildFilterDefsFromCustomFields } from '../utils/customFieldFilters'

function applyTypedTag(filters: FilterDef[], typed: string) {
  const onApply = jest.fn()
  render(
    <I18nProvider locale="en" dict={{}}>
      <FilterOverlay open filters={filters} initialValues={{}} onOpenChange={() => {}} onApply={onApply} />
    </I18nProvider>,
  )
  const input = screen.getByRole('textbox')
  fireEvent.change(input, { target: { value: typed } })
  fireEvent.keyDown(input, { key: 'Enter' })
  fireEvent.click(screen.getAllByRole('button', { name: 'Apply' })[0])
  return onApply
}

describe('FilterOverlay with multi-text custom field filters (#11871)', () => {
  it.each([
    ['without options', undefined],
    ['with options', [{ value: 'bug', label: 'Bug' }]],
  ])('keeps a typed value for a multi-text field %s', (_label, options) => {
    const filters = buildFilterDefsFromCustomFields([
      { key: 'labels', kind: 'text', filterable: true, multi: true, options },
    ])
    const onApply = applyTypedTag(filters, 'a')
    expect(screen.getByText('a')).toBeTruthy()
    expect(onApply).toHaveBeenCalledWith({ cf_labelsIn: ['a'] })
  })
})

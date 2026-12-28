/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { FilterOverlay } from '../FilterOverlay'

it.each([undefined, false, true])('accepts typed tags only when allowCustomValues is true (%s)', (allowCustomValues) => {
  const onApply = jest.fn()
  render(
    <I18nProvider locale="en" dict={{}}>
      <FilterOverlay
        open
        filters={[{ id: 'tags', label: 'Tags', type: 'tags', options: [{ value: 'known', label: 'Known' }], allowCustomValues }]}
        initialValues={{}}
        onOpenChange={() => {}}
        onApply={onApply}
      />
    </I18nProvider>,
  )
  const input = screen.getByRole('textbox')
  fireEvent.change(input, { target: { value: 'typed-tag' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(screen.queryByText('typed-tag') !== null).toBe(allowCustomValues === true)
  fireEvent.change(input, { target: { value: 'Known' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  fireEvent.click(screen.getAllByRole('button', { name: 'Apply' })[0])
  expect(onApply).toHaveBeenCalledWith({ tags: allowCustomValues ? ['typed-tag', 'known'] : ['known'] })
})

/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { render, screen } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { FilterOverlay, type FilterDef } from '../FilterOverlay'

function renderOverlay(filters: FilterDef[], initialValues: Record<string, unknown> = {}) {
  return render(
    <I18nProvider locale="en" dict={{}}>
      <FilterOverlay
        open={true}
        onOpenChange={() => {}}
        filters={filters}
        initialValues={initialValues}
        onApply={jest.fn()}
        onClear={jest.fn()}
      />
    </I18nProvider>,
  )
}

describe('FilterOverlay accessible names', () => {
  it('names a text filter by its label, not by its placeholder', () => {
    renderOverlay([{ id: 'name', label: 'Company name', type: 'text', placeholder: 'e.g. Acme' }])
    expect(screen.getByRole('textbox', { name: 'Company name' })).toBeInTheDocument()
  })

  it('names a select filter by its label, not by the selected value', () => {
    renderOverlay(
      [
        {
          id: 'status',
          label: 'Status',
          type: 'select',
          options: [
            { value: 'active', label: 'Active' },
            { value: 'inactive', label: 'Inactive' },
          ],
        },
      ],
      { status: 'active' },
    )
    expect(screen.getByRole('combobox', { name: 'Status' })).toBeInTheDocument()
  })

  it('names a yes/no filter by its label', () => {
    renderOverlay([{ id: 'inKrs', label: 'Registered in KRS', type: 'checkbox' }], { inKrs: true })
    expect(screen.getByRole('combobox', { name: 'Registered in KRS' })).toBeInTheDocument()
  })

  it('leaves the tooltip text out of the name', () => {
    renderOverlay([
      {
        id: 'status',
        label: 'Status',
        tooltip: 'Lifecycle status',
        type: 'select',
        options: [{ value: 'active', label: 'Active' }],
      },
    ])
    expect(screen.getByRole('combobox', { name: 'Status' })).toBeInTheDocument()
  })

  it('names the group of a composite filter by its label', () => {
    renderOverlay([{ id: 'createdAt', label: 'Created', type: 'dateRange' }])
    expect(screen.getByRole('group', { name: 'Created' })).toBeInTheDocument()
  })

  it('names the group of a multi-value select by its label', () => {
    renderOverlay([
      {
        id: 'types',
        label: 'Types',
        type: 'select',
        multiple: true,
        options: [
          { value: 'a', label: 'A' },
          { value: 'b', label: 'B' },
        ],
      },
    ])
    expect(screen.getByRole('group', { name: 'Types' })).toBeInTheDocument()
  })
})

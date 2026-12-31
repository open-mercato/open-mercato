/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { ToolPickerDrawer } from '../components/authoring/ToolPickerDrawer'
import type { CatalogToolItem } from '../components/authoring/types'

const CATALOG_TOOLS: CatalogToolItem[] = [
  {
    id: 'sales.list_orders',
    label: 'List orders',
    description: 'Read sales orders',
    moduleId: 'sales',
    requiredFeatures: [],
  },
  {
    id: 'customers.get_company',
    label: 'Get company',
    description: 'Read company profile',
    moduleId: 'customers',
    requiredFeatures: [],
  },
]

function renderDrawer(props: Partial<React.ComponentProps<typeof ToolPickerDrawer>> = {}) {
  const onOpenChange = props.onOpenChange ?? jest.fn()
  const onApply = props.onApply ?? jest.fn()
  const utils = render(
    <I18nProvider locale="en" dict={{}}>
      <ToolPickerDrawer
        open={props.open ?? true}
        onOpenChange={onOpenChange}
        catalogTools={props.catalogTools ?? CATALOG_TOOLS}
        selectedTools={props.selectedTools ?? []}
        inheritedTools={props.inheritedTools ?? new Set()}
        onApply={onApply}
      />
    </I18nProvider>,
  )
  return { ...utils, onOpenChange, onApply }
}

describe('ToolPickerDrawer keyboard and nested-Escape behavior', () => {
  beforeAll(() => {
    if (!Element.prototype.hasPointerCapture) {
      Element.prototype.hasPointerCapture = () => false
    }
    if (!Element.prototype.setPointerCapture) {
      Element.prototype.setPointerCapture = () => {}
    }
    if (!Element.prototype.releasePointerCapture) {
      Element.prototype.releasePointerCapture = () => {}
    }
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = () => {}
    }
  })

  it('keeps the drawer open when Escape closes the nested module filter select, then closes on a second Escape', async () => {
    const onOpenChange = jest.fn()
    renderDrawer({ onOpenChange })

    const drawer = screen.getByTestId('tool-picker-drawer')
    expect(drawer).toBeTruthy()

    const moduleTrigger = screen.getByTestId('tool-picker-module-filter')
    fireEvent.keyDown(moduleTrigger, { key: 'ArrowDown' })

    await waitFor(() => {
      expect(moduleTrigger.getAttribute('aria-expanded')).toBe('true')
    })

    const listbox = await screen.findByRole('listbox')
    fireEvent.keyDown(listbox, { key: 'Escape' })

    await waitFor(() => {
      expect(moduleTrigger.getAttribute('aria-expanded')).toBe('false')
    })
    expect(onOpenChange).not.toHaveBeenCalledWith(false)

    fireEvent.keyDown(drawer, { key: 'Escape' })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('applies selected tools in sorted ascending order on Ctrl+Enter', () => {
    const onApply = jest.fn()
    const onOpenChange = jest.fn()
    renderDrawer({ onApply, onOpenChange })

    fireEvent.click(screen.getByText('sales.list_orders'))
    fireEvent.click(screen.getByText('customers.get_company'))

    const drawer = screen.getByTestId('tool-picker-drawer')
    fireEvent.keyDown(drawer, { key: 'Enter', ctrlKey: true })

    expect(onApply).toHaveBeenCalledWith(['customers.get_company', 'sales.list_orders'])
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})

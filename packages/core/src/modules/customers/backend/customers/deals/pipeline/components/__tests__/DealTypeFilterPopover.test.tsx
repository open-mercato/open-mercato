/** @jest-environment jsdom */

import * as React from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import translations from '../../../../../../i18n/en.json'
import { CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE } from '../../../../../../lib/dictionaries'
import { DealTypeFilterPopover, type DealTypeFilter } from '../DealTypeFilterPopover'

type DictionaryState = { data: { entries: { value: string; label: string }[] }; error?: unknown }
const mockDictionary = jest.fn<DictionaryState, unknown[]>()
jest.mock('../../../../../../components/detail/hooks/useCustomerDictionary', () => ({
  useCustomerDictionary: (...args: unknown[]) => mockDictionary(...args),
}))

function mountFilter(value: DealTypeFilter = { mode: 'all' }, loadedTokens: string[] = []) {
  const onApply = jest.fn()
  render(
    <I18nProvider locale="en" dict={translations}>
      <DealTypeFilterPopover value={value} onApply={onApply} loadedTokens={loadedTokens} />
    </I18nProvider>,
  )
  const chip = screen.getByRole('button', { name: /^Deal type:/ })
  fireEvent.click(chip)
  return { chip, onApply, dialog: within(screen.getByRole('dialog', { name: 'Deal type' })) }
}

beforeEach(() => {
  mockDictionary.mockReturnValue({ data: { entries: [{ value: 'upsell', label: 'Expansion' }] } })
})

describe('DealTypeFilterPopover', () => {
  it.each(['ctrlKey', 'metaKey'])('applies exact dictionary and retained tokens using %s+Enter', (modifier) => {
    const { dialog, onApply } = mountFilter({ mode: 'unspecified' }, ['upsell', 'Upsell', 'Upsell', 'none'])
    const unspecified = dialog.getByRole('button', { name: 'Unspecified' })
    expect(unspecified).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(dialog.getByRole('button', { name: 'Expansion' }))
    const retained = dialog.getByRole('button', { name: 'Upsell (not in list)' })
    fireEvent.click(retained)
    fireEvent.click(dialog.getByRole('button', { name: 'none (not in list)' }))
    expect(unspecified).toHaveAttribute('aria-pressed', 'false')
    fireEvent.keyDown(retained, { key: 'Enter', [modifier]: true })
    expect(onApply).toHaveBeenCalledWith({ mode: 'tokens', tokens: ['upsell', 'Upsell', 'none'] })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('discards drafts on Escape and replaces tokens when Unspecified or All is chosen', () => {
    const { chip, dialog, onApply } = mountFilter({ mode: 'tokens', tokens: ['upsell'] })
    fireEvent.click(dialog.getByRole('button', { name: 'All' }))
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(onApply).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    fireEvent.click(chip)
    expect(screen.getByRole('button', { name: 'Expansion' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Unspecified' }))
    expect(screen.getByRole('button', { name: 'Expansion' })).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(onApply).toHaveBeenLastCalledWith({ mode: 'unspecified' })
    fireEvent.click(chip)
    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(onApply).toHaveBeenLastCalledWith({ mode: 'all' })
  })

  it('keeps an applied token that is neither in the dictionary nor on a loaded card deselectable', () => {
    const { dialog, onApply } = mountFilter({ mode: 'tokens', tokens: ['retired'] })
    const retired = dialog.getByRole('button', { name: 'retired (not in list)' })
    expect(retired).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(retired)
    fireEvent.click(dialog.getByRole('button', { name: 'Expansion' }))
    fireEvent.click(dialog.getByRole('button', { name: 'Apply' }))
    expect(onApply).toHaveBeenCalledWith({ mode: 'tokens', tokens: ['upsell'] })
  })

  it('prevents a 33rd token while allowing changes to the first 32', () => {
    const entries = Array.from({ length: 33 }, (_, index) => ({ value: String(index), label: `Type ${index}` }))
    mockDictionary.mockReturnValue({ data: { entries } })
    const { dialog, onApply } = mountFilter({ mode: 'tokens', tokens: entries.slice(0, 31).map((entry) => entry.value) })
    fireEvent.click(dialog.getByRole('button', { name: 'Type 31' }))
    const last = dialog.getByRole('button', { name: 'Type 32' })
    expect(last).toBeDisabled()
    fireEvent.click(last)
    fireEvent.click(dialog.getByRole('button', { name: 'Type 0' }))
    expect(last).toBeEnabled()
    fireEvent.click(last)
    fireEvent.click(dialog.getByRole('button', { name: 'Apply' }))
    expect(onApply).toHaveBeenCalledWith({ mode: 'tokens', tokens: entries.slice(1).map((entry) => entry.value) })
  })

  it('bounds the popover to the available viewport width so Close and Apply stay reachable on narrow phones', () => {
    mountFilter()
    expect(screen.getByRole('dialog', { name: 'Deal type' })).toHaveClass('min-w-0', 'max-w-[var(--radix-popover-content-available-width)]')
  })

  it('offers only loaded raw tokens, All and Unspecified when an organization is required', () => {
    mockDictionary.mockReturnValue({
      data: { entries: [{ value: 'stale', label: 'Previous organization' }] },
      error: Object.assign(new Error(), { status: 400, code: CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE }),
    })
    const { dialog } = mountFilter({ mode: 'all' }, ['Upsell', 'upsell', 'Upsell'])
    expect(dialog.getByText(translations['customers.deals.kanban.filter.dealTypes.organizationRequired'])).toBeInTheDocument()
    expect(dialog.queryByText('Previous organization')).not.toBeInTheDocument()
    for (const name of ['Upsell (not in list)', 'upsell (not in list)', 'All', 'Unspecified']) {
      expect(dialog.getByRole('button', { name })).toBeEnabled()
    }
  })
})

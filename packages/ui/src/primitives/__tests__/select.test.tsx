import * as React from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectTriggerLeading, SelectValue } from '../select'
import { ContentSecurityPolicyProvider } from '../../theme/ContentSecurityPolicyProvider'

describe('Select leading visual', () => {
  it('copies only the option text into the trigger instead of duplicating its explicit visual', async () => {
    render(<Select defaultValue="alpha">
      <SelectTrigger aria-label="Company"><SelectTriggerLeading><img alt="" src="company.png" /></SelectTriggerLeading><SelectValue /></SelectTrigger>
      <SelectContent><SelectItem value="alpha" leading={<img alt="" src="company.png" />}>Alpha</SelectItem></SelectContent>
    </Select>)
    const trigger = screen.getByRole('combobox', { name: 'Company' })
    await waitFor(() => expect(trigger).toHaveTextContent('Alpha'))
    expect(trigger.querySelectorAll('img')).toHaveLength(1)
    expect(trigger.querySelector('[data-slot="select-item-leading"]')).toBeNull()
  })

  it('keeps multiple leading visuals out of the value line clamp', () => {
    render(<Select defaultValue="planned">
      <SelectTrigger aria-label="Status">
        <SelectTriggerLeading>
          <svg aria-label="Planned icon" />
          <span aria-label="Planned color" />
        </SelectTriggerLeading>
        <SelectValue />
      </SelectTrigger>
      <SelectContent><SelectItem value="planned">Planned</SelectItem></SelectContent>
    </Select>)

    const trigger = screen.getByRole('combobox', { name: 'Status' })
    expect(trigger.className).toContain('[&>span:not([data-slot=select-trigger-leading])]:line-clamp-1')
    expect(trigger.className).not.toContain('[&>span]:line-clamp-1')
  })

  it('preserves controlled values when a parent changes the selection', async () => {
    const content = (value: string) => <Select value={value} onValueChange={() => {}}>
      <SelectTrigger aria-label="Company"><SelectValue /></SelectTrigger>
      <SelectContent><SelectItem value="alpha">Alpha</SelectItem><SelectItem value="beta" leading={<img alt="" src="beta.png" />}>Beta</SelectItem></SelectContent>
    </Select>
    const { rerender } = render(content('alpha'))
    rerender(content('beta'))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Company' })).toHaveTextContent('Beta'))
    expect(screen.getByRole('combobox', { name: 'Company' }).querySelector('img')).toBeNull()
  })
})

describe('Select content security policy', () => {
  const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')

  beforeAll(() => {
    // jsdom has no scrollIntoView; Radix calls it on the selected item when the list opens.
    Element.prototype.scrollIntoView ??= () => undefined
  })

  afterAll(() => {
    if (originalScrollIntoView) {
      Object.defineProperty(Element.prototype, 'scrollIntoView', originalScrollIntoView)
    } else {
      Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    }
  })

  it('gives the viewport stylesheet Radix injects the request nonce', async () => {
    render(<ContentSecurityPolicyProvider nonce="test-nonce">
      <Select defaultOpen defaultValue="alpha">
        <SelectTrigger aria-label="Company"><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="alpha">Alpha</SelectItem></SelectContent>
      </Select>
    </ContentSecurityPolicyProvider>)
    await screen.findByRole('listbox')
    const styles = Array.from(document.querySelectorAll('style'))
      .filter((style) => style.textContent?.includes('[data-radix-select-viewport]'))
    expect(styles.length).toBeGreaterThan(0)
    for (const style of styles) expect(style.getAttribute('nonce')).toBe('test-nonce')
  })
})

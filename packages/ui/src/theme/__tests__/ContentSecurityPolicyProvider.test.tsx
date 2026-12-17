import * as React from 'react'
import { render, screen } from '@testing-library/react'
import { Select, SelectContent, SelectItem, SelectTrigger } from '../../primitives/select'
import { ContentSecurityPolicyProvider, useContentSecurityPolicyNonce } from '../ContentSecurityPolicyProvider'
import { BrandStyleRuntime } from '../BrandStyleRuntime'
import { BRAND_STYLE_ELEMENT_ID, saveBrandStyle } from '../brand-style'

function Consumer() {
  const nonce = useContentSecurityPolicyNonce()
  return <style data-testid="module-style" nonce={nonce}>{'.example{display:block}'}</style>
}

afterEach(() => {
  saveBrandStyle(null)
  window.localStorage.clear()
  delete (globalThis as typeof globalThis & { __webpack_nonce__?: string }).__webpack_nonce__
})

it('authorizes the viewport stylesheet when a select opens in a portal', () => {
  render(
    <ContentSecurityPolicyProvider nonce="documentNonce">
      <Select defaultOpen>
        <SelectTrigger aria-label="Destination" />
        <SelectContent><SelectItem value="archive">Archive</SelectItem></SelectContent>
      </Select>
    </ContentSecurityPolicyProvider>,
  )
  const viewport = document.querySelector('[data-radix-select-viewport]')
  expect(viewport?.previousElementSibling).toHaveAttribute('nonce', 'documentNonce')
})

it('keeps the original document nonce across client navigation', () => {
  const view = render(<ContentSecurityPolicyProvider nonce="documentNonce"><Consumer /></ContentSecurityPolicyProvider>)
  expect(screen.getByTestId('module-style')).toHaveAttribute('nonce', 'documentNonce')
  view.rerender(<ContentSecurityPolicyProvider nonce="navigationNonce"><Consumer /></ContentSecurityPolicyProvider>)
  expect(screen.getByTestId('module-style')).toHaveAttribute('nonce', 'documentNonce')
  expect((globalThis as typeof globalThis & { __webpack_nonce__?: string }).__webpack_nonce__).toBe('documentNonce')
})

it('adds the document nonce to dynamic brand styles', () => {
  saveBrandStyle({
    version: 1,
    logo: null,
    light: { '--primary': '#124488', '--primary-hover': '#113366', '--primary-foreground': '#FFFFFF' },
    dark: { '--primary': '#AACCFF', '--primary-hover': '#88AADD', '--primary-foreground': '#000000' },
  })
  render(<ContentSecurityPolicyProvider nonce="documentNonce"><BrandStyleRuntime /></ContentSecurityPolicyProvider>)
  expect(document.getElementById(BRAND_STYLE_ELEMENT_ID)).toHaveAttribute('nonce', 'documentNonce')
})

it('turns off zod schema compilation (eval) under a CSP nonce', () => {
  const { z } = jest.requireActual<typeof import('zod')>('zod')
  z.config({ jitless: false })
  render(<ContentSecurityPolicyProvider nonce="documentNonce"><span /></ContentSecurityPolicyProvider>)
  expect(z.config().jitless).toBe(true)
})

it('puts the document nonce on the style elements of the Select and ScrollArea viewports', async () => {
  const { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } = await import('../../primitives/select')
  const { ScrollAreaRoot, ScrollAreaViewport } = await import('../../primitives/scroll-area')
  render(
    <ContentSecurityPolicyProvider nonce="documentNonce">
      <Select defaultValue="a" open>
        <SelectTrigger><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="a">A</SelectItem></SelectContent>
      </Select>
      <ScrollAreaRoot><ScrollAreaViewport>content</ScrollAreaViewport></ScrollAreaRoot>
    </ContentSecurityPolicyProvider>,
  )
  const styles = Array.from(document.querySelectorAll('style'))
  expect(styles.length).toBeGreaterThanOrEqual(2)
  for (const style of styles) expect(style).toHaveAttribute('nonce', 'documentNonce')
})

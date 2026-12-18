/** @jest-environment jsdom */
import { render } from '@testing-library/react'
import { LoginBrandPanel } from '../LoginBrandPanel'

function renderStyle() {
  const { container } = render(<LoginBrandPanel />)
  return container.querySelector('style')!
}

describe('LoginBrandPanel', () => {
  it('renders a single static layered radial-gradient panel without blur filters or animations', () => {
    const { container, getByTestId } = render(<LoginBrandPanel />)
    const panel = getByTestId('login-brand-panel')
    const style = container.querySelector('style')!
    const css = style.textContent ?? ''

    expect(panel.querySelectorAll('div')).toHaveLength(0)
    expect(panel.className).not.toMatch(/\bblur-/)
    expect(css).not.toMatch(/@keyframes\b/)
    expect(css).not.toMatch(/\banimation\s*:/)
    expect(css).not.toMatch(/\bfilter\s*:/)
    expect(css).toContain('radial-gradient(')
    expect(css).toContain('var(--brand-lime)')
    expect(css).toContain('var(--brand-yellow)')
    expect(css).toContain('var(--brand-violet)')
    expect(css).toContain('var(--card)')
  })

  it('keeps each brand color near full strength at the center of its shape before it fades', () => {
    const css = renderStyle().textContent ?? ''

    for (const token of ['--brand-lime', '--brand-yellow', '--brand-violet']) {
      const firstStops = Array.from(
        css.matchAll(new RegExp(`radial-gradient\\(ellipse [^,]+, color-mix\\(in srgb, var\\(${token}\\) (\\d+)%, transparent\\) ([\\d.]+)%`, 'g')),
      ).map((match) => ({ strength: Number(match[1]), position: Number(match[2]) }))

      expect(firstStops.some((stop) => stop.strength >= 90 && stop.position > 0)).toBe(true)
    }
  })

  it('ships a separate layout for portrait screens', () => {
    const rules = Array.from(renderStyle().sheet!.cssRules)
    const portrait = rules.filter((rule): rule is CSSMediaRule => rule instanceof CSSMediaRule && rule.conditionText.includes('orientation: portrait'))

    expect(portrait).toHaveLength(1)
    expect(portrait[0].cssText).toContain('.om-login-brand-panel')
  })

  it('scopes every autofill selector to the login page', () => {
    const rules = Array.from(renderStyle().sheet!.cssRules)
    const selectors = rules
      .filter((rule): rule is CSSStyleRule => rule instanceof CSSStyleRule && rule.selectorText.includes('autofill'))
      .flatMap((rule) => rule.selectorText.split(',').map((selector) => selector.trim()))

    expect(selectors.sort()).toEqual([
      '[data-auth-login] input:-webkit-autofill',
      '[data-auth-login] input:-webkit-autofill:focus',
      '[data-auth-login] input:-webkit-autofill:hover',
    ])
  })
})

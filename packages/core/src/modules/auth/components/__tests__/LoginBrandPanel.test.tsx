/** @jest-environment jsdom */
import { render } from '@testing-library/react'
import { LoginBrandPanel } from '../LoginBrandPanel'

function renderStyle() {
  const { container } = render(<LoginBrandPanel />)
  return container.querySelector('style')!
}

describe('LoginBrandPanel', () => {
  it('runs each drift once and holds its final frame within five seconds', () => {
    const css = renderStyle().textContent
    expect(css).not.toContain('infinite')

    const animations = Array.from(css.matchAll(/\banimation:\s*([^;}]+)/g), ([, value]) => value.trim())
      .filter((value) => value !== 'none')
    expect(animations).toHaveLength(2)
    for (const animation of animations) {
      const settings = animation.split(/\s+/)
      expect(settings).toEqual(expect.arrayContaining(['1', 'forwards']))
      const times = settings.filter((value) => /^\d*\.?\d+m?s$/.test(value))
      expect(times).toHaveLength(1)
      const [duration] = times
      const seconds = parseFloat(duration) / (duration.endsWith('ms') ? 1000 : 1)
      expect(seconds).toBeLessThanOrEqual(5)
    }
  })

  it('disables both drifts when reduced motion is requested', () => {
    expect(renderStyle().textContent).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\.animate-brand-drift-a,\s*\.animate-brand-drift-b\s*\{\s*animation:\s*none;/,
    )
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

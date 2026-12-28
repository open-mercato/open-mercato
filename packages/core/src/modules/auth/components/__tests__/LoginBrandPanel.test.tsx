/** @jest-environment jsdom */
import { render } from '@testing-library/react'
import { LoginBrandPanel } from '../LoginBrandPanel'

function renderStyle() {
  const { container } = render(<LoginBrandPanel />)
  return container.querySelector('style')!
}

function getBrandBackground(rules: CSSRuleList) {
  const panelRule = Array.from(rules).find(
    (rule): rule is CSSStyleRule => rule instanceof CSSStyleRule && rule.selectorText === '.om-login-brand-panel',
  )
  return panelRule?.style.getPropertyValue('background') ?? ''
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

  it('keeps full-strength brand colors within the five-layer paint budget in both orientations', () => {
    const rules = renderStyle().sheet!.cssRules
    const portrait = Array.from(rules).find(
      (rule): rule is CSSMediaRule => rule instanceof CSSMediaRule && rule.conditionText === '(orientation: portrait)',
    )

    const landscapeBackground = getBrandBackground(rules)
    const portraitBackground = portrait ? getBrandBackground(portrait.cssRules) : ''
    expect(landscapeBackground).not.toBe(portraitBackground)
    for (const background of [landscapeBackground, portraitBackground]) {
      expect(background.match(/radial-gradient\(/g)).toHaveLength(5)
      for (const token of ['--brand-lime', '--brand-yellow', '--brand-violet']) {
        expect(background).toMatch(new RegExp(`var\\(${token}\\) [1-9]\\d?%, transparent\\)`))
      }
    }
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

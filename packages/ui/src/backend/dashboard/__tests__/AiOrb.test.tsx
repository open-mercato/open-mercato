/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render } from '@testing-library/react'
import { AiOrb } from '../v2/AiOrb'

function mockReducedMotion(reduced: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: reduced && query === '(prefers-reduced-motion: reduce)',
    media: query,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
  })) as unknown as typeof window.matchMedia
}

describe('AiOrb', () => {
  it('moves through SVG animation, without a style element the page policy would block', () => {
    mockReducedMotion(false)
    const { container } = render(<AiOrb />)

    expect(container.querySelector('style')).toBeNull()
    expect(container.querySelectorAll('animate')).toHaveLength(1)
    const transforms = [...container.querySelectorAll('animateTransform')].map((node) => node.getAttribute('type'))
    expect(transforms).toEqual(['scale', 'translate', 'rotate', 'rotate'])
  })

  it('stays still when the user prefers reduced motion', () => {
    mockReducedMotion(true)
    const { container } = render(<AiOrb />)

    expect(container.querySelector('svg')).not.toBeNull()
    expect(container.querySelectorAll('animate, animateTransform')).toHaveLength(0)
  })
})

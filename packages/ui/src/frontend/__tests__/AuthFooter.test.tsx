import type { ComponentProps } from 'react'
import { render, screen } from '@testing-library/react'
import { usePathname } from 'next/navigation'
import { AuthFooter } from '../AuthFooter'

jest.mock('next/navigation', () => ({ usePathname: jest.fn() }))
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ prefetch, ...props }: ComponentProps<'a'> & { prefetch?: boolean }) => <a {...props} data-prefetch={String(prefetch)} />,
}))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string) => key,
}))
jest.mock('../LanguageSwitcher', () => ({ LanguageSwitcher: () => null }))

describe('AuthFooter', () => {
  it.each(['/login', '/onboarding', '/onboarding/activate'])('renders by default on %s', (pathname) => {
    jest.mocked(usePathname).mockReturnValue(pathname)
    render(<AuthFooter />)

    expect(screen.getByRole('contentinfo')).toBeInTheDocument()
    for (const link of screen.getAllByRole('link')) expect(link).toHaveAttribute('data-prefetch', 'false')
  })

  it.each(['/privacy', '/login/reset'])('renders nothing on %s', (pathname) => {
    jest.mocked(usePathname).mockReturnValue(pathname)
    const { container } = render(<AuthFooter />)

    expect(container).toBeEmptyDOMElement()
  })

  it('lets a login page provide its own footer', () => {
    jest.mocked(usePathname).mockReturnValue('/login')
    const { container } = render(<AuthFooter hideOnLogin />)

    expect(container).toBeEmptyDOMElement()
  })

  it('keeps the onboarding footer when hideOnLogin is enabled', () => {
    jest.mocked(usePathname).mockReturnValue('/onboarding')
    render(<AuthFooter hideOnLogin />)

    expect(screen.getByRole('contentinfo')).toBeInTheDocument()
  })
})

/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { AppShell, ApplyBreadcrumb } from '../AppShell'
import { saveBrandStyle } from '../../theme/brand-style'
import { dismissRecordConflict, showRecordConflict } from '../conflicts/store'
import { clearNavBadge, setNavBadge } from '../nav/navBadges'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import es from '../../../../../apps/mercato/src/i18n/es.json'

const mockInjectionSpot = jest.fn()
let mockPathname = '/backend/users'
let mockInjectionSpotRendersNothing = false
let mockInjectedMenuItemsBySurface: Record<string, unknown[]> = {}

jest.mock('next/link', () => {
  const React = require('react')
  return React.forwardRef(({ children, href, ...rest }: any, ref: React.ForwardedRef<HTMLAnchorElement>) => (
    <a href={typeof href === 'string' ? href : href?.toString?.()} ref={ref} {...rest}>
      {children}
    </a>
  ))
})

jest.mock('next/image', () => {
  const React = require('react')
  return (props: any) => {
    const { unoptimized, ...rest } = props
    return <img alt={rest.alt} data-unoptimized={unoptimized ? 'true' : 'false'} {...rest} />
  }
})

jest.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
  useSearchParams: () => new URLSearchParams('tab=profile'),
  useRouter: () => ({
    refresh: jest.fn(),
    push: jest.fn(),
  }),
}))

jest.mock('../injection/InjectionSpot', () => ({
  InjectionSpot: (props: { spotId: string; context?: Record<string, unknown> }) => {
    mockInjectionSpot(props)
    if (mockInjectionSpotRendersNothing) return null
    return <div data-testid={`injection-spot:${props.spotId}`} />
  },
}))

jest.mock('../injection/useInjectedMenuItems', () => ({
  useInjectedMenuItems: (surfaceId: string) => ({
    items: mockInjectedMenuItemsBySurface[surfaceId] ?? [],
    isLoading: false,
  }),
}))

jest.mock('../injection/eventBridge', () => ({
  useEventBridge: jest.fn(),
}))

jest.mock('../injection/StatusBadgeInjectionSpot', () => ({
  StatusBadgeInjectionSpot: () => (
    mockInjectionSpotRendersNothing ? null : <div data-testid="status-badge-injection-spot" />
  ),
}))

jest.mock('../operations/LastOperationBanner', () => ({
  LastOperationBanner: () => <div data-testid="last-operation-banner" />,
}))

jest.mock('../progress/ProgressTopBar', () => ({
  ProgressTopBar: () => <div data-testid="progress-top-bar" />,
}))

jest.mock('../indexes/PartialIndexBanner', () => ({
  PartialIndexBanner: () => <div data-testid="partial-index-banner" />,
}))

jest.mock('../FlashMessages', () => ({
  FlashMessages: () => <div data-testid="flash-messages" />,
}))

jest.mock('../../frontend/LanguageSwitcher', () => ({
  LanguageSwitcher: () => <div data-testid="language-switcher" />,
}))

jest.mock('../devtools', () => ({
  UmesDevToolsPanel: () => null,
}))

const dict = {
  'appShell.productName': 'Mercato',
  'appShell.skipToMainContent': 'Skip to main content',
  'appShell.menu': 'Menu',
  'appShell.toggleSidebar': 'Toggle sidebar',
  'appShell.collapseSidebar': 'Collapse',
  'appShell.expandSidebar': 'Expand',
  'appShell.userFallback': 'User',
  'appShell.goToDashboard': 'Go to dashboard',
  'appShell.closeMenu': 'Close',
  'common.terms': 'Terms',
  'common.privacy': 'Privacy',
  'dashboard.title': 'Dashboard',
  'custom.page.title': 'Custom Page',
  'custom.page.breadcrumb': 'Custom Trail',
}

const groups = [
  {
    id: 'core',
    name: 'Core',
    items: [
      { href: '/backend/users', title: 'Users List' },
      { href: '/backend/roles', title: 'Roles' },
    ],
  },
]

describe('AppShell', () => {
  beforeEach(() => {
    mockInjectionSpot.mockClear()
    mockPathname = '/backend/users'
    mockInjectionSpotRendersNothing = false
  })

  beforeAll(() => {
    const storage: Record<string, string> = {}
    Object.defineProperty(window, 'localStorage', {
      value: {
        getItem: (key: string) => storage[key] ?? null,
        setItem: (key: string, value: string) => {
          storage[key] = value
        },
        removeItem: (key: string) => {
          delete storage[key]
        },
      },
      configurable: true,
    })
    if (typeof globalThis.Response === 'undefined') {
      globalThis.Response = class MockResponse {
        _body: string; status: number; headers: Headers
        constructor(body?: string | null, init?: ResponseInit) {
          this._body = body ?? ''; this.status = init?.status ?? 200
          this.headers = new Headers(init?.headers)
        }
        get ok() { return this.status >= 200 && this.status < 300 }
        async json() { return JSON.parse(this._body) }
        async text() { return this._body }
      } as unknown as typeof Response
    }
    if (!globalThis.fetch) {
      globalThis.fetch = jest.fn().mockResolvedValue(
        new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } }),
      ) as typeof fetch
    }
  })

  it('names the home crumb with text when the dashboard is the current page', () => {
    mockPathname = '/backend'
    renderWithProviders(
      <AppShell email="demo@example.com" groups={groups}>
        <div>Dashboard content</div>
      </AppShell>,
      { dict },
    )

    const breadcrumbNav = screen.getByRole('navigation', { name: 'Breadcrumb' })
    const currentPage = breadcrumbNav.querySelector('[data-slot="breadcrumb-page"]') as HTMLElement
    expect(currentPage).toHaveAttribute('aria-current', 'page')
    // `aria-label` is not allowed on a span without a role, so it may be
    // ignored and the icon-only crumb left without a name.
    expect(currentPage).not.toHaveAttribute('aria-label')
    expect(currentPage).toHaveTextContent('Dashboard')
  })

  it.each([
    ['versioned', { v: 1, data: { core: false } }],
    ['legacy', { Core: false }],
  ])('preserves %s sidebar preferences while navigation hydrates', async (variant, preference) => {
    mockPathname = '/backend'
    const storageKey = 'om:sidebarOpenGroups'
    const stored = JSON.stringify(preference)
    window.localStorage.setItem(storageKey, stored)
    const previousFetch = global.fetch
    const previousWindowFetch = window.fetch
    const previousOriginalFetch = (window as Window & { __omOriginalFetch?: typeof fetch }).__omOriginalFetch
    const adminNavApi = `/api/auth/admin/nav-storage-${variant}`
    let resolveChrome: (response: Response) => void = () => {}
    const chromeResponse = new Promise<Response>((resolve) => { resolveChrome = resolve })
    const fetchMock: typeof fetch = jest.fn((input: RequestInfo | URL) =>
      String(input) === adminNavApi
        ? chromeResponse
        : Promise.resolve(new Response('[]', { status: 200 })),
    )
    global.fetch = fetchMock
    window.fetch = fetchMock
    ;(window as Window & { __omOriginalFetch?: typeof fetch }).__omOriginalFetch = fetchMock

    try {
      renderWithProviders(
        <AppShell groups={[]} adminNavApi={adminNavApi}><div>Body</div></AppShell>,
        { dict },
      )
      expect(window.localStorage.getItem(storageKey)).toBe(stored)

      await act(async () => {
        resolveChrome(new Response(JSON.stringify({
          groups,
          settingsSections: [],
          settingsPathPrefixes: [],
          profileSections: [],
          profilePathPrefixes: [],
          grantedFeatures: [],
          roles: [],
        }), { status: 200, headers: { 'content-type': 'application/json' } }))
      })

      await waitFor(() => expect(screen.getByRole('button', { name: 'Core' })).toHaveAttribute('aria-expanded', 'false'))
      expect(screen.queryByText('Users List')).not.toBeInTheDocument()
      await waitFor(() => {
        expect(JSON.parse(window.localStorage.getItem(storageKey) ?? 'null')).toEqual({ v: 1, data: { core: false } })
      })
    } finally {
      window.localStorage.removeItem(storageKey)
      global.fetch = previousFetch
      window.fetch = previousWindowFetch
      ;(window as Window & { __omOriginalFetch?: typeof fetch }).__omOriginalFetch = previousOriginalFetch
    }
  })

  it('renders navigation and breadcrumbs with translations applied via ApplyBreadcrumb', async () => {
    renderWithProviders(
      <AppShell
        email="demo@example.com"
        groups={groups}
        breadcrumb={[{ label: 'Initial' }]}
        currentTitle="Initial"
      >
        <ApplyBreadcrumb
          titleKey="custom.page.title"
          breadcrumb={[{ label: 'Custom Trail', labelKey: 'custom.page.breadcrumb', href: '/custom' }]}
        />
        <div>Child content</div>
      </AppShell>,
      { dict },
    )

    expect(screen.getByText('Users List')).toBeInTheDocument()
    expect(screen.getAllByText('Terms')[0]).toBeInTheDocument()
    expect(screen.getByTestId('flash-messages')).toBeInTheDocument()
    expect(screen.getByTestId('injection-spot:backend:layout:top')).toBeInTheDocument()
    expect(screen.getByTestId('injection-spot:backend:record:current')).toBeInTheDocument()
    expect(screen.getByTestId('injection-spot:backend:layout:footer')).toBeInTheDocument()
    expect(screen.getByTestId('injection-spot:backend:sidebar:top')).toBeInTheDocument()
    expect(screen.getByTestId('injection-spot:backend:sidebar:footer')).toBeInTheDocument()
    expect(screen.getByTestId('injection-spot:backend-mutation:global')).toBeInTheDocument()
    expect(screen.getByText('Child content')).toBeInTheDocument()

    const breadcrumbNav = screen.getByRole('navigation', { name: 'Breadcrumb' })
    expect(breadcrumbNav).toHaveAttribute('data-slot', 'breadcrumb')
    expect(breadcrumbNav).toHaveAttribute('data-divider', 'arrow')
    const dashboardHome = within(breadcrumbNav).getByRole('link', { name: 'Dashboard' })
    expect(dashboardHome).toHaveAttribute('href', '/backend')
    const activePage = within(breadcrumbNav).getByText((_, el) => el?.getAttribute('data-slot') === 'breadcrumb-page')
    expect(activePage).toHaveAttribute('aria-current', 'page')
    expect(mockInjectionSpot).toHaveBeenCalledWith(
      expect.objectContaining({
        spotId: 'backend-mutation:global',
        context: {
          path: '/backend/users',
          query: 'tab=profile',
        },
      }),
    )
    expect(mockInjectionSpot).toHaveBeenCalledWith(
      expect.objectContaining({
        spotId: 'backend:record:current',
        context: {
          path: '/backend/users',
          query: 'tab=profile',
        },
      }),
    )
  })

  it('provides a skip link targeting the focusable main content landmark', () => {
    renderWithProviders(
      <AppShell email="demo@example.com" groups={groups}>
        <div>Child content</div>
      </AppShell>,
      { dict },
    )

    expect(screen.getByRole('link', { name: 'Skip to main content' })).toHaveAttribute('href', '#main-content')
    expect(screen.getByRole('main')).toHaveAttribute('id', 'main-content')
    expect(screen.getByRole('main')).toHaveAttribute('tabindex', '-1')
  })

  // Modules portal banners (e.g. record locks) into `#om-top-banners`; while
  // nothing is portaled in, the slot must not keep its bottom margin as an
  // empty gap above every page.
  it('collapses the top banner slot while it is empty and keeps it as a portal target', () => {
    renderWithProviders(
      <AppShell email="demo@example.com" groups={groups}>
        <div>Child content</div>
      </AppShell>,
      { dict },
    )

    const bannerSlot = document.getElementById('om-top-banners')
    expect(bannerSlot).not.toBeNull()
    expect(bannerSlot).toHaveClass('empty:hidden')
    expect(bannerSlot).toBeEmptyDOMElement()

    const banner = document.createElement('div')
    banner.textContent = 'Multiple users are currently on this record.'
    bannerSlot?.appendChild(banner)

    expect(bannerSlot).not.toBeEmptyDOMElement()
    expect(bannerSlot).toHaveTextContent('Multiple users are currently on this record.')
  })

  it('keeps the incoming page breadcrumb when the pathname change and ApplyBreadcrumb land in the same commit', () => {
    const { rerender } = renderWithProviders(
      <AppShell email="demo@example.com" groups={groups}>
        <ApplyBreadcrumb breadcrumb={[{ label: 'Users List' }]} />
      </AppShell>,
      { dict },
    )

    mockPathname = '/backend/roles'
    rerender(
      <AppShell email="demo@example.com" groups={groups}>
        <ApplyBreadcrumb breadcrumb={[{ label: 'Roles' }]} />
      </AppShell>,
    )

    const breadcrumbNav = screen.getByRole('navigation', { name: 'Breadcrumb' })
    const activePage = within(breadcrumbNav).getByText((_, el) => el?.getAttribute('data-slot') === 'breadcrumb-page')
    expect(activePage).toHaveTextContent('Roles')
    expect(within(breadcrumbNav).getByRole('link', { name: 'Dashboard' })).toHaveAttribute('href', '/backend')
  })

  it('renders sidebar group labels in the full muted text color', () => {
    renderWithProviders(
      <AppShell email="demo@example.com" groups={groups}>
        <div>Content</div>
      </AppShell>,
      { dict },
    )

    const labels = Array.from(document.querySelectorAll('[data-sidebar-group="true"] > button'))
    expect(labels.length).toBeGreaterThan(0)
    for (const label of labels) {
      // An opacity modifier on the muted text token drops 12 px labels to
      // 2.77:1 on white and 4.17:1 on the dark background.
      expect(label.className).toMatch(/(^|\s)text-muted-foreground(\s|$)/)
      expect(label.className).not.toMatch(/text-muted-foreground\/\d+/)
    }
  })

  it('applies a local logo immediately and restores the original shell logo', () => {
    const logo = 'data:image/png;base64,aGVsbG8='
    renderWithProviders(<AppShell email="demo@example.com" groups={groups} logo={{ src: '/original-logo.png', alt: 'Original brand' }}><div>Body</div></AppShell>, { dict })
    expect(screen.getByAltText('Original brand')).toHaveAttribute('src', '/original-logo.png')
    act(() => saveBrandStyle({
      version: 1,
      logo,
      light: { '--primary': '#124488', '--primary-hover': '#113366', '--primary-foreground': '#FFFFFF' },
      dark: { '--primary': '#AACCFF', '--primary-hover': '#88AADD', '--primary-foreground': '#000000' },
    }))
    const brandedImage = screen.getAllByRole('img').find(image => image.getAttribute('src') === logo)
    expect(brandedImage).toHaveClass('object-contain')
    act(() => saveBrandStyle(null))
    expect(screen.getByAltText('Original brand')).toHaveAttribute('src', '/original-logo.png')
  })

  it('hides the backend footer status bar when requested', () => {
    renderWithProviders(
      <AppShell
        email="demo@example.com"
        groups={groups}
        version="1.2.3"
        hideFooter
      >
        <div>Child content</div>
      </AppShell>,
      { dict },
    )

    expect(screen.getByText('Child content')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Terms' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Privacy' })).not.toBeInTheDocument()
    expect(screen.getByTestId('injection-spot:backend:layout:footer')).toBeInTheDocument()
  })

  it('hides global chrome but keeps page content and layout injection spots in embedded mode', () => {
    renderWithProviders(
      <AppShell
        email="demo@example.com"
        groups={groups}
        version="1.2.3"
        rightHeaderSlot={<span>Account menu</span>}
        embedded
      >
        <div>Child content</div>
      </AppShell>,
      { dict },
    )

    expect(screen.getByText('Child content')).toBeInTheDocument()
    expect(screen.getByTestId('appshell-root')).toHaveAttribute('data-embedded', 'true')
    expect(screen.queryByText('Account menu')).not.toBeInTheDocument()
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Terms' })).not.toBeInTheDocument()
    expect(screen.getByRole('main')).toBeInTheDocument()
    expect(screen.getByTestId('injection-spot:backend:layout:footer')).toBeInTheDocument()
  })

  it('keeps global chrome when embedded mode is off', () => {
    renderWithProviders(
      <AppShell email="demo@example.com" groups={groups} rightHeaderSlot={<span>Account menu</span>}>
        <div>Child content</div>
      </AppShell>,
      { dict },
    )

    expect(screen.getByTestId('appshell-root')).not.toHaveAttribute('data-embedded')
    expect(screen.getByText('Account menu')).toBeInTheDocument()
    expect(screen.getAllByRole('complementary').length).toBeGreaterThan(0)
  })

  it.each([
    ['internal-file', '/api/attachments/file/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    ['internal-image-query', '/api/attachments/image/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/acme.svg?width=320&height=320'],
    ['external-webp', 'https://example.com/acme-wide-logo.webp'],
  ])('uses an aspect-ratio-preserving backend chrome brand logo when enabled for %s', async (variant, logoSrc) => {
    const previousFetch = global.fetch
    const previousWindowFetch = window.fetch
    const previousOriginalFetch = (window as Window & { __omOriginalFetch?: typeof fetch }).__omOriginalFetch
    const { promise: navResponseReady, resolve: resolveNavResponse } = Promise.withResolvers<void>()
    const fetchMock = jest.fn(async () => {
      await navResponseReady
      return new Response(JSON.stringify({
        brand: {
          name: 'Acme',
          logo: {
            src: logoSrc,
            alt: 'Acme logo',
            preserveAspectRatio: true,
          },
        },
        groups,
        settingsSections: [],
        settingsPathPrefixes: [],
        profileSections: [],
        profilePathPrefixes: [],
        grantedFeatures: [],
        roles: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    global.fetch = fetchMock
    window.fetch = fetchMock
    ;(window as Window & { __omOriginalFetch?: typeof fetch }).__omOriginalFetch = fetchMock

    try {
      renderWithProviders(
        <AppShell
          email="demo@example.com"
          groups={[]}
          adminNavApi={`/api/auth/admin/nav-brand-logo-${variant}`}
        >
          <div>Child content</div>
        </AppShell>,
        { dict },
      )

      await act(async () => {
        resolveNavResponse()
      })

      const logo = screen.getByAltText('Acme logo')
      expect(logo).toHaveAttribute('src', logoSrc)
      expect(logo).toHaveAttribute('data-unoptimized', 'true')
      expect(logo).toHaveClass('object-contain')
      expect(logo).not.toHaveClass('rounded-full')
      expect(screen.getByText('Acme')).toBeInTheDocument()
    } finally {
      global.fetch = previousFetch
      window.fetch = previousWindowFetch
      ;(window as Window & { __omOriginalFetch?: typeof fetch }).__omOriginalFetch = previousOriginalFetch
    }
  })

  it('uses the cropped icon treatment for backend chrome brand logos by default', async () => {
    const previousFetch = global.fetch
    const previousWindowFetch = window.fetch
    const previousOriginalFetch = (window as Window & { __omOriginalFetch?: typeof fetch }).__omOriginalFetch
    const logoSrc = 'https://example.com/acme-wide-logo.webp'
    const { promise: navResponseReady, resolve: resolveNavResponse } = Promise.withResolvers<void>()
    const fetchMock = jest.fn(async () => {
      await navResponseReady
      return new Response(JSON.stringify({
        brand: {
          name: 'Acme',
          logo: {
            src: logoSrc,
            alt: 'Acme logo',
          },
        },
        groups,
        settingsSections: [],
        settingsPathPrefixes: [],
        profileSections: [],
        profilePathPrefixes: [],
        grantedFeatures: [],
        roles: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    global.fetch = fetchMock
    window.fetch = fetchMock
    ;(window as Window & { __omOriginalFetch?: typeof fetch }).__omOriginalFetch = fetchMock

    try {
      renderWithProviders(
        <AppShell
          email="demo@example.com"
          groups={[]}
          adminNavApi="/api/auth/admin/nav-brand-logo-cropped"
        >
          <div>Child content</div>
        </AppShell>,
        { dict },
      )

      await act(async () => {
        resolveNavResponse()
      })

      const logo = screen.getByAltText('Acme logo')
      expect(logo).toHaveAttribute('src', logoSrc)
      expect(logo).toHaveAttribute('data-unoptimized', 'true')
      expect(logo).toHaveClass('object-cover')
      expect(logo).toHaveClass('rounded-full')
      expect(logo).not.toHaveClass('object-contain')
    } finally {
      global.fetch = previousFetch
      window.fetch = previousWindowFetch
      ;(window as Window & { __omOriginalFetch?: typeof fetch }).__omOriginalFetch = previousOriginalFetch
    }
  })

  describe('active navigation item on routes sharing a text prefix', () => {
    const ACTIVE_CLASS = 'bg-sidebar-accent text-sidebar-accent-foreground'
    const prefixGroups = [
      {
        id: 'orders',
        name: 'Orders',
        items: [
          {
            href: '/backend/orders',
            title: 'Orders desk',
            children: [
              { href: '/backend/orders/items', title: 'Order items' },
              { href: '/backend/orders/items-returned', title: 'Returned items' },
            ],
          },
        ],
      },
      {
        id: 'orders-archive',
        name: 'Archive',
        items: [
          {
            href: '/backend/orders-archive',
            title: 'Archive desk',
            children: [{ href: '/backend/orders-archive/batches', title: 'Archive batches' }],
          },
        ],
      },
    ]

    const renderAt = (pathname: string, settingsPathPrefixes: string[] = []) => {
      mockPathname = pathname
      renderWithProviders(
        <AppShell email="demo@example.com" groups={prefixGroups} settingsPathPrefixes={settingsPathPrefixes}>
          <div>Content</div>
        </AppShell>,
        { dict },
      )
    }

    it('does not mark or expand an item of another module', () => {
      renderAt('/backend/orders-archive/batches')

      expect(screen.getByRole('link', { name: 'Archive batches' }).className).toContain(ACTIVE_CLASS)
      expect(screen.getByRole('link', { name: 'Orders desk' }).className).not.toContain(ACTIVE_CLASS)
      expect(screen.queryByRole('link', { name: 'Order items' })).not.toBeInTheDocument()
    })

    it('marks a single child when a sibling shares its prefix', () => {
      renderAt('/backend/orders/items-returned')

      expect(screen.getByRole('link', { name: 'Returned items' }).className).toContain(ACTIVE_CLASS)
      expect(screen.getByRole('link', { name: 'Order items' }).className).not.toContain(ACTIVE_CLASS)
    })

    it('keeps the list item marked on its versioned detail page', () => {
      renderAt('/backend/orders-v2/42')

      expect(screen.getByRole('link', { name: 'Orders desk' }).className).toContain(ACTIVE_CLASS)
      expect(screen.getByRole('link', { name: 'Archive desk' }).className).not.toContain(ACTIVE_CLASS)
    })

    it('keeps a module in the main sidebar when a settings prefix only shares its text', () => {
      renderAt('/backend/orders-archive/batches', ['/backend/orders'])

      expect(screen.getByRole('link', { name: 'Archive desk' })).toBeInTheDocument()
      expect(screen.getByRole('link', { name: 'Archive batches' }).className).toContain(ACTIVE_CLASS)
    })
  })

  it('renders nested settings links when settings parent route is active', async () => {
    mockPathname = '/backend/entities/user'

    renderWithProviders(
      <AppShell
        email="demo@example.com"
        groups={groups}
        settingsPathPrefixes={['/backend/entities/user']}
        settingsSections={[
          {
            id: 'data-designer',
            label: 'Data Designer',
            items: [
              {
                id: 'user-entities',
                label: 'User Entities',
                href: '/backend/entities/user',
                children: [
                  {
                    id: 'calendar-entity',
                    label: 'Calendar Entity',
                    href: '/backend/entities/user/example%3Acalendar_entity/records',
                  },
                ],
              },
            ],
          },
        ]}
      >
        <div>Settings content</div>
      </AppShell>,
      { dict },
    )

    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'Calendar Entity' })).toHaveAttribute(
        'href',
        '/backend/entities/user/example%3Acalendar_entity/records',
      )
    })
  })

  it('resets breadcrumb to server-provided values when pathname changes', async () => {
    mockPathname = '/backend/users'

    const { rerender } = renderWithProviders(
      <AppShell
        email="demo@example.com"
        groups={groups}
        currentTitle="Users List"
        breadcrumb={[{ label: 'Users List' }]}
      >
        <div>Page content</div>
      </AppShell>,
      { dict },
    )

    const getBreadcrumbText = () => {
      const allNavs = screen.getAllByRole('navigation')
      const breadcrumbNav = allNavs.find((nav) => nav.classList.contains('text-sm'))
      return breadcrumbNav?.textContent ?? ''
    }

    await waitFor(() => {
      expect(getBreadcrumbText()).toContain('Users List')
    })

    mockPathname = '/backend'

    rerender(
      <AppShell
        email="demo@example.com"
        groups={groups}
        currentTitle=""
      >
        <div>Dashboard content</div>
      </AppShell>,
    )

    await waitFor(() => {
      expect(screen.getByText('Dashboard content')).toBeInTheDocument()
      expect(getBreadcrumbText()).not.toContain('Users List')
    })
  })

  it('keeps the new page breadcrumb after client-side navigation', async () => {
    mockPathname = '/backend/documents'

    const { rerender } = renderWithProviders(
      <AppShell
        email="demo@example.com"
        groups={groups}
        currentTitle="Documents"
        breadcrumb={[{ label: 'Documents' }]}
      >
        <ApplyBreadcrumb title="Documents" breadcrumb={[{ label: 'Documents' }]} />
        <div>Documents list</div>
      </AppShell>,
      { dict },
    )

    await waitFor(() => {
      expect(within(screen.getByRole('navigation', { name: 'Breadcrumb' })).getByText('Documents')).toBeInTheDocument()
    })

    mockPathname = '/backend/documents/document-id'
    rerender(
      <AppShell
        email="demo@example.com"
        groups={groups}
        currentTitle="Documents"
        breadcrumb={[{ label: 'Documents' }]}
      >
        <ApplyBreadcrumb
          title="Document"
          breadcrumb={[
            { label: 'Documents', href: '/backend/documents' },
            { label: 'Document' },
          ]}
        />
        <div>Document detail</div>
      </AppShell>,
    )

    await waitFor(() => {
      const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' })
      expect(within(breadcrumb).getByRole('link', { name: 'Documents' })).toHaveAttribute('href', '/backend/documents')
      expect(within(breadcrumb).getByText('Document')).toHaveAttribute('aria-current', 'page')
    })
  })

  it('keeps settings parent item active on descendant routes outside explicit child list', async () => {
    mockPathname = '/backend/entities/user/example%3Acalendar_entity'

    renderWithProviders(
      <AppShell
        email="demo@example.com"
        groups={groups}
        settingsPathPrefixes={['/backend/entities/user']}
        settingsSections={[
          {
            id: 'data-designer',
            label: 'Data Designer',
            items: [
              {
                id: 'user-entities',
                label: 'User Entities',
                href: '/backend/entities/user',
                children: [
                  {
                    id: 'calendar-entity',
                    label: 'Calendar Entity',
                    href: '/backend/entities/user/example%3Acalendar_entity/records',
                  },
                ],
              },
            ],
          },
        ]}
      >
        <div>Settings content</div>
      </AppShell>,
      { dict },
    )

    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'User Entities' })).toHaveClass('bg-sidebar-accent')
      expect(screen.getByRole('link', { name: 'Calendar Entity' })).toBeInTheDocument()
    })
  })

  it('hydrates backend chrome from the shared bootstrap payload and flips the ready marker', async () => {
    const previousFetch = global.fetch
    const previousWindowFetch = window.fetch
    const previousOriginalFetch = (window as Window & { __omOriginalFetch?: typeof fetch }).__omOriginalFetch
    const { promise: navResponseReady, resolve: resolveNavResponse } = Promise.withResolvers<void>()
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof Request
          ? input.url
          : input.toString()
      if (url.includes('/api/auth/admin/nav')) {
        await navResponseReady
        return new Response(JSON.stringify({
          groups: [
            {
              id: 'core',
              name: 'Core',
              defaultName: 'Core',
              items: [
                {
                  href: '/backend/users',
                  title: 'Users List',
                  defaultTitle: 'Users List',
                  enabled: true,
                },
              ],
            },
          ],
          settingsSections: [],
          settingsPathPrefixes: [],
          profileSections: [],
          profilePathPrefixes: ['/backend/profile/'],
          grantedFeatures: ['auth.*'],
          roles: ['admin'],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
    global.fetch = fetchMock
    window.fetch = fetchMock
    ;(window as Window & { __omOriginalFetch?: typeof fetch }).__omOriginalFetch = fetchMock

    try {
      renderWithProviders(
        <AppShell
          email="demo@example.com"
          groups={[]}
          adminNavApi="/api/auth/admin/nav"
        >
          <div>Hydrated content</div>
        </AppShell>,
        { dict },
      )

      expect(screen.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'false')

      await act(async () => {
        resolveNavResponse()
      })

      expect(screen.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true')
      expect(screen.getByText('Users List')).toBeInTheDocument()
    } finally {
      global.fetch = previousFetch
      window.fetch = previousWindowFetch
      ;(window as Window & { __omOriginalFetch?: typeof fetch }).__omOriginalFetch = previousOriginalFetch
    }
  })

  describe('main sidebar nav badges', () => {
    const badgeGroups = [
      {
        id: 'sales',
        name: 'Sales',
        items: [
          {
            href: '/backend/sales',
            title: 'Sales',
            children: [{ href: '/backend/sales/pending', title: 'Pending orders' }],
          },
          { href: '/backend/roles', title: 'Roles' },
        ],
      },
    ]

    afterEach(() => {
      act(() => {
        clearNavBadge('/backend/sales')
        clearNavBadge('/backend/sales/pending')
      })
    })

    it('renders item count badges on main menu items and their children', () => {
      mockPathname = '/backend/sales'
      const { container } = renderWithProviders(
        <AppShell email="demo@example.com" groups={badgeGroups}>
          <div>Body</div>
        </AppShell>,
        { dict },
      )

      const sidebar = within(screen.getByTestId('sidebar'))
      expect(sidebar.queryByLabelText('7 pending')).not.toBeInTheDocument()

      act(() => {
        setNavBadge('/backend/sales', { count: 7, label: '7 pending' })
        setNavBadge('/backend/sales/pending', { count: 120 })
      })

      const parentLink = container.querySelector('[data-menu-item-id="/backend/sales"]') as HTMLElement
      expect(within(parentLink).getByLabelText('7 pending')).toHaveTextContent('7')
      const childLink = container.querySelector('[data-menu-item-id="/backend/sales/pending"]') as HTMLElement
      expect(within(childLink).getByLabelText('99+')).toHaveTextContent('99+')
      const rolesLink = container.querySelector('[data-menu-item-id="/backend/roles"]') as HTMLElement
      expect(rolesLink.querySelectorAll('[aria-label]')).toHaveLength(0)
    })
  })

  describe('sidebar layout', () => {
    const multiGroups = [
      groups[0],
      {
        id: 'commerce',
        name: 'Commerce',
        items: [{ href: '/backend/orders', title: 'Orders' }],
      },
      {
        id: 'ops',
        name: 'Ops',
        items: [{ href: '/backend/jobs', title: 'Jobs' }],
      },
    ]

    it('collapses sidebar injection-spot wrappers when their spots render nothing', async () => {
      mockInjectionSpotRendersNothing = true

      const { container } = renderWithProviders(
        <AppShell email="demo@example.com" groups={groups}>
          <div>Child content</div>
        </AppShell>,
        { dict },
      )

      await waitFor(() => {
        expect(screen.getByText('Users List')).toBeInTheDocument()
      })

      const wrappers = Array.from(container.querySelectorAll('[data-sidebar-injection-wrapper="true"]'))
      expect(wrappers.length).toBeGreaterThan(0)
      for (const wrapper of wrappers) {
        // The spot rendered nothing, so the wrapper is an empty flex child of the sidebar's
        // `gap-3` column and would still cost a full gap unless it collapses itself.
        expect(wrapper.children).toHaveLength(0)
        expect(wrapper).toHaveClass('empty:hidden')
      }
    })

    it('keeps every sidebar injection spot inside a self-collapsing wrapper', async () => {
      const { container } = renderWithProviders(
        <AppShell email="demo@example.com" groups={groups}>
          <div>Child content</div>
        </AppShell>,
        { dict },
      )

      await waitFor(() => {
        expect(screen.getByText('Users List')).toBeInTheDocument()
      })

      const sidebarSpotIds = ['backend:sidebar:top', 'backend:sidebar:nav', 'backend:sidebar:nav:footer', 'backend:sidebar:footer']
      for (const spotId of sidebarSpotIds) {
        const spot = container.querySelector(`[data-testid="injection-spot:${spotId}"]`)
        expect(spot).not.toBeNull()
        expect(spot!.closest('[data-sidebar-injection-wrapper="true"]')).not.toBeNull()
      }
    })

    it('renders group separators on the group wrapper itself, skipping the last visible group', async () => {
      const { container } = renderWithProviders(
        <AppShell email="demo@example.com" groups={multiGroups}>
          <div>Child content</div>
        </AppShell>,
        { dict },
      )

      await waitFor(() => {
        expect(screen.getByText('Orders')).toBeInTheDocument()
      })

      const sidebar = screen.getByTestId('sidebar')
      const groupWrappers = Array.from(sidebar.querySelectorAll('[data-sidebar-group="true"]'))
      expect(groupWrappers).toHaveLength(multiGroups.length)
      groupWrappers.forEach((wrapper, index) => {
        const isLast = index === groupWrappers.length - 1
        expect(wrapper).toHaveClass(isLast ? 'px-3' : 'border-b')
        expect(wrapper.classList.contains('border-b')).toBe(!isLast)
        expect(wrapper.classList.contains('pb-2')).toBe(!isLast)
      })

      // The old standalone bleeding separator elements must not come back — they were what
      // forced the scroll container's negative-margin bleed in the first place.
      expect(container.querySelectorAll('[data-sidebar-scroll="true"] div.border-t')).toHaveLength(0)
    })

    it('pads sidebar content blocks instead of bleeding the scroll container out of the aside', async () => {
      const { container } = renderWithProviders(
        <AppShell email="demo@example.com" groups={groups}>
          <div>Child content</div>
        </AppShell>,
        { dict },
      )

      await waitFor(() => {
        expect(screen.getByText('Users List')).toBeInTheDocument()
      })

      const scrollContainers = Array.from(container.querySelectorAll('[data-sidebar-scroll="true"]'))
      expect(scrollContainers.length).toBeGreaterThan(0)
      for (const scroller of scrollContainers) {
        expect(scroller).toHaveClass('overflow-x-hidden')
        for (const className of Array.from(scroller.classList)) {
          expect(className.startsWith('-ml-')).toBe(false)
          expect(className.startsWith('-mr-')).toBe(false)
        }
      }
    })
  })

  describe('two-level sidebar (settings/profile mode)', () => {
    it('renders main + section sidebars side-by-side when on a settings path', async () => {
      mockPathname = '/backend/entities/user'

      const { container } = renderWithProviders(
        <AppShell
          email="demo@example.com"
          groups={groups}
          settingsPathPrefixes={['/backend/entities/user']}
          settingsSections={[
            {
              id: 'data-designer',
              label: 'Data Designer',
              items: [
                { id: 'user-entities', label: 'User Entities', href: '/backend/entities/user' },
              ],
            },
          ]}
        >
          <div>Settings content</div>
        </AppShell>,
        { dict },
      )

      await waitFor(() => {
        expect(screen.getByText('User Entities')).toBeInTheDocument()
      })

      const sectionAside = screen.getByTestId('appshell-section-sidebar')
      expect(sectionAside).toBeInTheDocument()
      expect(within(sectionAside).getByText('User Entities')).toBeInTheDocument()
      // Main aside is auto-collapsed (icons only) when on a section path; the
      // labels live in the `title` tooltip attribute, not as visible text.
      expect(container.querySelector('a[href="/backend/users"]')).not.toBeNull()
      expect(container.querySelector('a[href="/backend/roles"]')).not.toBeNull()
    })

    it('section header renders chevron + title as a single Back-to-Main link', async () => {
      mockPathname = '/backend/entities/user'

      renderWithProviders(
        <AppShell
          email="demo@example.com"
          groups={groups}
          settingsSectionTitle="Settings"
          settingsPathPrefixes={['/backend/entities/user']}
          settingsSections={[
            {
              id: 'data-designer',
              label: 'Data Designer',
              items: [
                { id: 'user-entities', label: 'User Entities', href: '/backend/entities/user' },
              ],
            },
          ]}
        >
          <div>Settings content</div>
        </AppShell>,
        { dict },
      )

      const backLink = await screen.findByTestId('appshell-section-back-to-main')
      expect(backLink).toHaveAttribute('href', '/backend')
      expect(backLink).toHaveAttribute('aria-label', 'Back to Main')
      expect(backLink.textContent).toContain('Settings')
    })

    it('does not render a duplicate search input inside the section sidebar', async () => {
      mockPathname = '/backend/entities/user'

      renderWithProviders(
        <AppShell
          email="demo@example.com"
          groups={groups}
          settingsPathPrefixes={['/backend/entities/user']}
          settingsSections={[
            {
              id: 'data-designer',
              label: 'Data Designer',
              items: [
                { id: 'user-entities', label: 'User Entities', href: '/backend/entities/user' },
              ],
            },
          ]}
        >
          <div>Settings content</div>
        </AppShell>,
        { dict },
      )

      const sectionAside = await screen.findByTestId('appshell-section-sidebar')
      expect(within(sectionAside).queryByLabelText('Search navigation')).toBeNull()
    })

    it('auto-collapses the main sidebar to 80px when mounting directly on a settings path', async () => {
      mockPathname = '/backend/entities/user'

      const { container } = renderWithProviders(
        <AppShell
          email="demo@example.com"
          groups={groups}
          settingsPathPrefixes={['/backend/entities/user']}
          settingsSections={[
            {
              id: 'data-designer',
              label: 'Data Designer',
              items: [
                { id: 'user-entities', label: 'User Entities', href: '/backend/entities/user' },
              ],
            },
          ]}
        >
          <div>Settings content</div>
        </AppShell>,
        { dict },
      )

      await waitFor(() => {
        const mainAside = container.querySelector('aside') as HTMLElement | null
        expect(mainAside).not.toBeNull()
        expect(mainAside!.style.width).toBe('80px')
      })
    })

    it('does not render the section sidebar when on a main route', async () => {
      mockPathname = '/backend/users'

      renderWithProviders(
        <AppShell
          email="demo@example.com"
          groups={groups}
          settingsPathPrefixes={['/backend/entities/user']}
          settingsSections={[
            {
              id: 'data-designer',
              label: 'Data Designer',
              items: [
                { id: 'user-entities', label: 'User Entities', href: '/backend/entities/user' },
              ],
            },
          ]}
        >
          <div>Main content</div>
        </AppShell>,
        { dict },
      )

      expect(screen.queryByTestId('appshell-section-sidebar')).toBeNull()
      expect(screen.queryByTestId('appshell-section-back-to-main')).toBeNull()
    })
  })

  it('renders nav icons from iconName when iconMarkup is missing', async () => {
    const previousFetch = global.fetch
    const previousWindowFetch = window.fetch
    const previousOriginalFetch = (window as Window & { __omOriginalFetch?: typeof fetch }).__omOriginalFetch
    const { promise: navResponseReady, resolve: resolveNavResponse } = Promise.withResolvers<void>()
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof Request
          ? input.url
          : input.toString()
      if (url.includes('/api/auth/admin/nav-icon-fallback')) {
        await navResponseReady
        return new Response(JSON.stringify({
          groups: [
            {
              id: 'checkout',
              name: 'Checkout',
              defaultName: 'Checkout',
              items: [
                {
                  href: '/backend/checkout/pay-links',
                  title: 'Pay Links',
                  defaultTitle: 'Pay Links',
                  enabled: true,
                  iconName: 'ticket',
                },
              ],
            },
          ],
          settingsSections: [],
          settingsPathPrefixes: [],
          profileSections: [],
          profilePathPrefixes: ['/backend/profile/'],
          grantedFeatures: ['checkout.view'],
          roles: ['admin'],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
    global.fetch = fetchMock
    window.fetch = fetchMock
    ;(window as Window & { __omOriginalFetch?: typeof fetch }).__omOriginalFetch = fetchMock

    try {
      renderWithProviders(
        <AppShell
          email="demo@example.com"
          groups={[]}
          adminNavApi="/api/auth/admin/nav-icon-fallback"
        >
          <div>Hydrated content</div>
        </AppShell>,
        { dict },
      )

      await act(async () => {
        resolveNavResponse()
      })

      expect(screen.getByText('Pay Links')).toBeInTheDocument()

      const link = screen.getByRole('link', { name: 'Pay Links' })
      expect(link.querySelector('svg.lucide-ticket')).toBeTruthy()
    } finally {
      global.fetch = previousFetch
      window.fetch = previousWindowFetch
      ;(window as Window & { __omOriginalFetch?: typeof fetch }).__omOriginalFetch = previousOriginalFetch
    }
  })

  // Regression: #1828 — skeleton must hide stale SSR groups until chrome resolves
  it('shows skeleton (not stale SSR groups) while chrome API is loading', async () => {
    const previousFetch = global.fetch
    const previousWindowFetch = window.fetch
    const previousOriginalFetch = (window as Window & { __omOriginalFetch?: typeof fetch }).__omOriginalFetch
    const { promise: navResponse, resolve: resolveNavResponse } = Promise.withResolvers<Response>()
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof Request
          ? input.url
          : input.toString()
      if (url.includes('/api/auth/admin/nav-flicker-regression')) {
        return navResponse
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
    global.fetch = fetchMock
    window.fetch = fetchMock
    ;(window as Window & { __omOriginalFetch?: typeof fetch }).__omOriginalFetch = fetchMock

    const staleGroups = [
      {
        id: 'core',
        name: 'Stale Core',
        items: [{ href: '/backend/stale-link', title: 'Stale Link' }],
      },
    ]

    try {
      renderWithProviders(
        <AppShell
          email="demo@example.com"
          groups={staleGroups}
          adminNavApi="/api/auth/admin/nav-flicker-regression"
        >
          <div>Hydrated content</div>
        </AppShell>,
        { dict },
      )

      expect(screen.getAllByTestId('backend-chrome-loading').length).toBeGreaterThan(0)
      expect(screen.queryByText('Stale Link')).toBeNull()
      expect(screen.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'false')

      const response = new Response(JSON.stringify({
        groups: [
          {
            id: 'core',
            name: 'Core',
            defaultName: 'Core',
            items: [
              {
                href: '/backend/users',
                title: 'Fresh Link',
                defaultTitle: 'Fresh Link',
                enabled: true,
              },
            ],
          },
        ],
        settingsSections: [],
        settingsPathPrefixes: [],
        profileSections: [],
        profilePathPrefixes: ['/backend/profile/'],
        grantedFeatures: ['auth.*'],
        roles: ['admin'],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
      await act(async () => {
        resolveNavResponse(response)
      })

      expect(screen.getByText('Fresh Link')).toBeInTheDocument()
      expect(screen.queryByTestId('backend-chrome-loading')).toBeNull()
      expect(screen.queryByText('Stale Link')).toBeNull()
    } finally {
      global.fetch = previousFetch
      window.fetch = previousWindowFetch
      ;(window as Window & { __omOriginalFetch?: typeof fetch }).__omOriginalFetch = previousOriginalFetch
    }
  })

  it('keeps placement order for injected settings sidebar siblings and highlights only the most specific active sibling', () => {
    const previousPathname = mockPathname
    mockPathname = '/backend/config/data-exit/subject'
    mockInjectedMenuItemsBySurface = {
      'menu:sidebar:settings': [
        {
          id: 'backend-config-data-exit-subject',
          label: 'GDPR subject export',
          href: '/backend/config/data-exit/subject',
          groupId: 'data_exit.settings.section',
          placement: { position: 'after', relativeTo: 'backend-config-data-exit' },
        },
      ],
    }

    try {
      renderWithProviders(
        <AppShell
          email="demo@example.com"
          groups={groups}
          settingsPathPrefixes={['/backend/config/data-exit']}
          settingsSections={[
            {
              id: 'data_exit.settings.section',
              label: 'Data & compliance',
              order: 999,
              items: [
                {
                  id: 'backend-config-data-exit',
                  label: 'Data exit',
                  href: '/backend/config/data-exit',
                  order: 900,
                },
              ],
            },
          ]}
        >
          <div>GDPR workbench</div>
        </AppShell>,
        { dict },
      )

      const dataExitLink = screen.getByRole('link', { name: 'Data exit' })
      const subjectLink = screen.getByRole('link', { name: 'GDPR subject export' })
      expect(dataExitLink.compareDocumentPosition(subjectLink) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(subjectLink.className).toContain('bg-sidebar-accent text-sidebar-accent-foreground')
      expect(dataExitLink.className).not.toContain('bg-sidebar-accent text-sidebar-accent-foreground')
    } finally {
      mockPathname = previousPathname
      mockInjectedMenuItemsBySurface = {}
    }
  })

  describe('sticky top stack and record conflict banner (#11795)', () => {
    afterEach(() => {
      act(() => dismissRecordConflict())
      document.body.querySelectorAll('[data-slot]').forEach((node) => node.remove())
    })

    it('groups header, ProgressTopBar, and RecordConflictBanner in one sticky top wrapper above main', () => {
      const { container } = renderWithProviders(
        <AppShell email="demo@example.com" groups={groups}>
          <div>Long page content</div>
        </AppShell>,
        { dict },
      )

      const stickyTop = screen.getByTestId('appshell-sticky-top')
      expect(stickyTop).toHaveClass('sticky', 'top-0', 'z-sticky', 'flex', 'max-h-svh', 'flex-col')

      const header = container.querySelector('header') as HTMLElement
      const progressBar = screen.getByTestId('progress-top-bar')
      const conflictSlot = screen.getByTestId('appshell-conflict-banner-slot')
      const main = screen.getByRole('main')

      expect(stickyTop.contains(header)).toBe(true)
      expect(stickyTop.contains(progressBar)).toBe(true)
      expect(stickyTop.contains(conflictSlot)).toBe(true)
      expect(header).not.toHaveClass('sticky')
      expect(header).toHaveClass('shrink-0')
      expect(main.contains(conflictSlot)).toBe(false)

      // Slot collapses when no conflict is active and aligns to main's container width when visible.
      expect(conflictSlot).toHaveClass('empty:hidden', 'shrink-0', 'max-w-screen-2xl', 'mx-auto', 'px-4', 'lg:px-6', 'pointer-events-none')
      expect(conflictSlot).toBeEmptyDOMElement()

      act(() => {
        showRecordConflict({ message: 'Record changed elsewhere.' })
      })

      const banner = screen.getByTestId('record-conflict-banner')
      expect(conflictSlot.contains(banner)).toBe(true)
      expect(main.contains(banner)).toBe(false)
      expect(banner).toHaveAttribute('data-placement', 'page')
      expect(header.compareDocumentPosition(banner) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(banner.compareDocumentPosition(progressBar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(banner.compareDocumentPosition(main) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })

    it('keeps modal portaling intact and collapses the sticky slot while a dialog is open', () => {
      const dialog = document.createElement('div')
      dialog.setAttribute('data-slot', 'dialog-content')
      dialog.setAttribute('data-state', 'open')
      document.body.appendChild(dialog)

      const { unmount } = renderWithProviders(
        <AppShell email="demo@example.com" groups={groups}>
          <div>Page content</div>
        </AppShell>,
        { dict },
      )

      act(() => {
        showRecordConflict({ message: 'Conflict inside dialog.' })
      })

      const banner = screen.getByTestId('record-conflict-banner')
      const conflictSlot = screen.getByTestId('appshell-conflict-banner-slot')
      expect(dialog.contains(banner)).toBe(true)
      expect(banner).toHaveAttribute('data-placement', 'modal')
      expect(conflictSlot).toBeEmptyDOMElement()

      unmount()
    })
  })

  describe('per-tenant branding identity', () => {
    function withMockedFetch(impl: (input: RequestInfo | URL) => Promise<Response>) {
      const prevGlobal = global.fetch
      const prevWindow = window.fetch
      const prevOriginal = (window as Window & { __omOriginalFetch?: typeof fetch }).__omOriginalFetch
      const mock = jest.fn(impl) as unknown as typeof fetch
      global.fetch = mock
      window.fetch = mock
      ;(window as Window & { __omOriginalFetch?: typeof fetch }).__omOriginalFetch = mock
      return () => {
        global.fetch = prevGlobal
        window.fetch = prevWindow
        ;(window as Window & { __omOriginalFetch?: typeof fetch }).__omOriginalFetch = prevOriginal
      }
    }

    afterEach(() => {
      act(() => saveBrandStyle(null))
    })

    it('renders SSR initialBrand light and dark logos with dark/light classes and unoptimized', () => {
      renderWithProviders(
        <AppShell
          email="demo@example.com"
          groups={groups}
          productName="Platform Default"
          initialBrand={{
            name: 'Acme Commerce',
            logo: { src: '/api/branding_profiles/logo/t1/light?v=abc', alt: 'Acme light' },
            darkLogo: { src: '/api/branding_profiles/logo/t1/dark?v=def', alt: 'Acme dark' },
          }}
        >
          <div>Page content</div>
        </AppShell>,
        { dict },
      )

      const lightImg = screen.getByAltText('Acme light')
      const darkImg = screen.getByAltText('Acme dark')
      expect(lightImg).toHaveAttribute('src', '/api/branding_profiles/logo/t1/light?v=abc')
      expect(lightImg).toHaveClass('dark:hidden')
      expect(lightImg).toHaveAttribute('data-unoptimized', 'true')
      expect(darkImg).toHaveAttribute('src', '/api/branding_profiles/logo/t1/dark?v=def')
      expect(darkImg).toHaveClass('hidden', 'dark:block')
      expect(darkImg).toHaveAttribute('data-unoptimized', 'true')
      expect(screen.getByText('Acme Commerce')).toBeInTheDocument()
    })

    it.each([
      { name: 'Acme Commerce', expectedAlt: 'Logotipo de Acme Commerce' },
      { name: undefined, expectedAlt: 'Logotipo de Open Mercato' },
    ])('localizes a tenant logo without supplied alt text (product name: $name)', ({ name, expectedAlt }) => {
      renderWithProviders(
        <AppShell
          email="demo@example.com"
          groups={groups}
          initialBrand={{
            name,
            logo: { src: '/api/branding_profiles/logo/t1/light?v=abc' },
            darkLogo: { src: '/api/branding_profiles/logo/t1/dark?v=def' },
          }}
        >
          <div>Page content</div>
        </AppShell>,
        { locale: 'es', dict: es },
      )

      expect(screen.getAllByAltText(expectedAlt).map((logo) => logo.getAttribute('src'))).toEqual([
        '/api/branding_profiles/logo/t1/light?v=abc',
        '/api/branding_profiles/logo/t1/dark?v=def',
      ])
    })

    it('keeps explicit SSR initialBrand={null} authoritative even when a delayed nav response returns stale tenantBranding', async () => {
      let resolveNav!: (value: Response) => void
      const navPromise = new Promise<Response>((res) => { resolveNav = res })
      const restore = withMockedFetch((input) => {
        if (String(input).includes('/api/auth/admin/nav-branding-ssr-null')) return navPromise
        return Promise.resolve(new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } }))
      })

      try {
        renderWithProviders(
          <AppShell
            email="demo@example.com"
            groups={groups}
            productName="Platform Default"
            initialBrand={null}
            adminNavApi="/api/auth/admin/nav-branding-ssr-null"
          >
            <div>Page content</div>
          </AppShell>,
          { dict },
        )

        await act(async () => {
          resolveNav(new Response(JSON.stringify({
            groups,
            settingsSections: [],
            settingsPathPrefixes: [],
            profileSections: [],
            profilePathPrefixes: [],
            grantedFeatures: [],
            roles: ['admin'],
            brand: null,
            tenantBranding: {
              productName: 'Stale Tenant Name',
              logos: { light: { src: '/api/branding_profiles/logo/t1/light?v=old', alt: 'Stale Logo' } },
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } }))
          await navPromise
        })

        await waitFor(() => {
          expect(screen.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true')
        })

        expect(screen.queryByText('Stale Tenant Name')).not.toBeInTheDocument()
        expect(screen.queryByAltText('Stale Logo')).not.toBeInTheDocument()
        expect(screen.getByText('Platform Default')).toBeInTheDocument()
      } finally {
        restore()
      }
    })

    it('applies tenant productName independently while falling back to organization brand logo when tenant has no logo', async () => {
      const restore = withMockedFetch((input) => {
        if (String(input).includes('/api/auth/admin/nav-branding-name-only')) {
          return Promise.resolve(new Response(JSON.stringify({
            groups,
            settingsSections: [],
            settingsPathPrefixes: [],
            profileSections: [],
            profilePathPrefixes: [],
            grantedFeatures: [],
            roles: ['admin'],
            brand: {
              name: 'Org Corp',
              logo: { src: '/api/attachments/image/org-logo', alt: 'Org logo' },
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } }))
        }
        return Promise.resolve(new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } }))
      })

      try {
        renderWithProviders(
          <AppShell
            email="demo@example.com"
            groups={groups}
            productName="Platform Default"
            initialBrand={{ name: 'Tenant Name Only' }}
            adminNavApi="/api/auth/admin/nav-branding-name-only"
          >
            <div>Page content</div>
          </AppShell>,
          { dict },
        )

        await waitFor(() => {
          expect(screen.getByAltText('Org logo')).toBeInTheDocument()
        })
        expect(screen.getByText('Tenant Name Only')).toBeInTheDocument()
        expect(screen.queryByText('Org Corp')).not.toBeInTheDocument()
      } finally {
        restore()
      }
    })

    it('uses nav tenantBranding as fallback only when initialBrand is omitted, and clears on nav null', async () => {
      const restore = withMockedFetch((input) => {
        if (String(input).includes('/api/auth/admin/nav-branding-fallback-set')) {
          return Promise.resolve(new Response(JSON.stringify({
            groups,
            settingsSections: [],
            settingsPathPrefixes: [],
            profileSections: [],
            profilePathPrefixes: [],
            grantedFeatures: [],
            roles: ['admin'],
            brand: null,
            tenantBranding: {
              productName: 'Nav Fallback Tenant',
              logos: { light: { src: '/api/branding_profiles/logo/t1/light?v=nav1', alt: 'Nav Tenant Logo' } },
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } }))
        }
        if (String(input).includes('/api/auth/admin/nav-branding-fallback-null')) {
          return Promise.resolve(new Response(JSON.stringify({
            groups,
            settingsSections: [],
            settingsPathPrefixes: [],
            profileSections: [],
            profilePathPrefixes: [],
            grantedFeatures: [],
            roles: ['admin'],
            brand: null,
            tenantBranding: null,
          }), { status: 200, headers: { 'content-type': 'application/json' } }))
        }
        return Promise.resolve(new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } }))
      })

      try {
        const { rerender } = renderWithProviders(
          <AppShell
            email="demo@example.com"
            groups={groups}
            productName="Platform Default"
            adminNavApi="/api/auth/admin/nav-branding-fallback-set"
          >
            <div>Page content</div>
          </AppShell>,
          { dict },
        )

        await waitFor(() => {
          expect(screen.getByText('Nav Fallback Tenant')).toBeInTheDocument()
          expect(screen.getByAltText('Nav Tenant Logo')).toBeInTheDocument()
        })

        rerender(
          <AppShell
            email="demo@example.com"
            groups={groups}
            productName="Platform Default"
            adminNavApi="/api/auth/admin/nav-branding-fallback-null"
          >
            <div>Page content</div>
          </AppShell>,
        )

        await waitFor(() => {
          expect(screen.queryByText('Nav Fallback Tenant')).not.toBeInTheDocument()
          expect(screen.getByText('Platform Default')).toBeInTheDocument()
        })
      } finally {
        restore()
      }
    })
  })

  describe('sidebar navigation search', () => {
    const searchDict = {
      ...dict,
      'appShell.openMenu': 'Open menu',
      'appShell.searchNavAria': 'Search navigation',
      'settings.sections.warehouse': 'Warehouse Ops',
    }

    afterEach(() => {
      window.localStorage.removeItem('om:sidebarOpenGroups')
    })

    it('matches main sidebar group titles case-insensitively, expands collapsed groups, and excludes hidden items', () => {
      const searchGroups = [
        ...groups,
        {
          id: 'wms',
          name: 'WMS',
          items: [
            {
              href: '/backend/wms/warehouses',
              title: 'Warehouses',
              children: [{ href: '/backend/wms/warehouses/zones', title: 'Zones' }],
            },
            { href: '/backend/wms/receiving', title: 'Receiving' },
            { href: '/backend/wms/debug', title: 'Internal Debug', hidden: true },
          ],
        },
        {
          id: 'wms-hidden',
          name: 'WMS Hidden',
          items: [{ href: '/backend/wms/secret', title: 'Secret', hidden: true }],
        },
      ]

      renderWithProviders(
        <AppShell email="demo@example.com" groups={searchGroups}>
          <div>Content</div>
        </AppShell>,
        { dict: searchDict },
      )

      const sidebar = screen.getByTestId('sidebar')
      const wmsToggle = within(sidebar).getByRole('button', { name: 'WMS' })
      fireEvent.click(wmsToggle)
      expect(within(sidebar).queryByText('Warehouses')).not.toBeInTheDocument()

      const searchInput = screen.getByLabelText('Search navigation')
      fireEvent.change(searchInput, { target: { value: '  wms ' } })

      expect(within(sidebar).getByRole('button', { name: 'WMS' })).toHaveAttribute('aria-expanded', 'true')
      expect(within(sidebar).getByText('Warehouses')).toBeInTheDocument()
      expect(within(sidebar).getByText('Receiving')).toBeInTheDocument()
      expect(within(sidebar).queryByText('Internal Debug')).not.toBeInTheDocument()
      expect(within(sidebar).queryByText('Zones')).not.toBeInTheDocument()
      expect(within(sidebar).queryByText('WMS Hidden')).not.toBeInTheDocument()
      expect(within(sidebar).queryByText('Core')).not.toBeInTheDocument()
      expect(within(sidebar).queryByText('Users List')).not.toBeInTheDocument()

      fireEvent.change(searchInput, { target: { value: 'roles' } })
      expect(within(sidebar).getByText('Core')).toBeInTheDocument()
      expect(within(sidebar).getByText('Roles')).toBeInTheDocument()
      expect(within(sidebar).queryByText('Users List')).not.toBeInTheDocument()
      expect(within(sidebar).queryByText('WMS')).not.toBeInTheDocument()
    })

    it('matches translated section titles and expands collapsed sections in the searchable section sidebar', async () => {
      mockPathname = '/backend/settings'

      renderWithProviders(
        <AppShell
          email="demo@example.com"
          groups={groups}
          settingsPathPrefixes={['/backend/settings']}
          settingsSections={[
            {
              id: 'warehouse',
              label: 'Fallback Label',
              labelKey: 'settings.sections.warehouse',
              items: [{ id: 'bin-rules', label: 'Bin Rules', href: '/backend/settings/bin-rules' }],
            },
            {
              id: 'security',
              label: 'Security',
              items: [{ id: 'audit-log', label: 'Audit Log', href: '/backend/settings/audit-log' }],
            },
          ]}
        >
          <div>Settings content</div>
        </AppShell>,
        { dict: searchDict },
      )

      fireEvent.click(screen.getByRole('button', { name: 'Open menu' }))
      const drawerPanel = document.getElementById('mobile-drawer-tabpanel') as HTMLElement
      expect(drawerPanel).not.toBeNull()

      const settingsTab = screen.getByRole('tab', { name: 'Settings' })
      if (settingsTab.getAttribute('aria-selected') !== 'true') {
        fireEvent.click(settingsTab)
      }

      const warehouseToggle = await within(drawerPanel).findByRole('button', { name: 'Warehouse Ops' })
      fireEvent.click(warehouseToggle)
      expect(within(drawerPanel).queryByText('Bin Rules')).not.toBeInTheDocument()

      const drawerSearch = within(drawerPanel).getByLabelText('Search navigation')
      fireEvent.change(drawerSearch, { target: { value: 'warehouse' } })

      expect(within(drawerPanel).getByRole('button', { name: 'Warehouse Ops' })).toHaveAttribute('aria-expanded', 'true')
      expect(within(drawerPanel).getByText('Bin Rules')).toBeInTheDocument()
      expect(within(drawerPanel).queryByText('Security')).not.toBeInTheDocument()
      expect(within(drawerPanel).queryByText('Audit Log')).not.toBeInTheDocument()

      // Desktop section sidebar sets hideSearch=true and must remain unfiltered.
      const desktopSectionAside = screen.getByTestId('appshell-section-sidebar')
      expect(within(desktopSectionAside).getByText('Security')).toBeInTheDocument()
      expect(within(desktopSectionAside).getByText('Audit Log')).toBeInTheDocument()
    })
  })
})

"use client"
import { type ReactNode, useEffect, useState, useCallback, useMemo } from 'react'
import Image from 'next/image'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '../primitives/button'
import { IconButton } from '../primitives/icon-button'
import { Skeleton } from '../primitives/skeleton'
import { usePortalInjectedMenuItems } from './hooks/usePortalInjectedMenuItems'
import { usePortalEventBridge } from './hooks/usePortalEventBridge'
import { mergeMenuItems } from '../backend/injection/mergeMenuItems'
import type { MergedMenuItem } from '../backend/injection/mergeMenuItems'
import { isNavPathActive } from '../backend/nav/navPath'
import { PortalNotificationBell } from './components/PortalNotificationBell'
import { usePortalContext } from './PortalContext'
import { apiCall } from '../backend/utils/apiCall'
import type { PortalNavGroup } from './utils/nav'

// Component replacement handle IDs (FROZEN once shipped)
export const PORTAL_SHELL_HANDLE = 'page:portal:layout'
export const PORTAL_HEADER_HANDLE = 'section:portal:header'
export const PORTAL_FOOTER_HANDLE = 'section:portal:footer'
export const PORTAL_SIDEBAR_HANDLE = 'section:portal:sidebar'
export const PORTAL_USER_MENU_HANDLE = 'section:portal:user-menu'

export type ShellLogo = {
  src: string
  alt?: string
}

export type PortalBranding = {
  productName?: string
  logo?: ShellLogo | null
  darkLogo?: ShellLogo | null
}

export type PortalShellProps = {
  children: ReactNode
  /** Override orgSlug (used on public pages without context) */
  orgSlug?: string
  /** Override organization name (used on public pages without context) */
  organizationName?: string
  /** Override the brand logo rendered in the header, footer, and sidebar. */
  logo?: ShellLogo
  /** Optional server-resolved tenant branding identity (light/dark logos + product name). */
  branding?: PortalBranding | null
  /** Whether to show authenticated layout. Auto-detected from context when omitted. */
  authenticated?: boolean
  /** Logout handler. Auto-provided from context when omitted. */
  onLogout?: () => void
  enableEventBridge?: boolean
  /** Override user name. Auto-read from context when omitted. */
  userName?: string
  /** Override user email. Auto-read from context when omitted. */
  userEmail?: string
}

function PortalBrandLogo({
  logo,
  darkLogo,
  size,
  priority,
  unoptimized,
}: {
  logo?: ShellLogo
  darkLogo?: ShellLogo
  size: number
  priority?: boolean
  unoptimized?: boolean
}) {
  const src = logo?.src ?? '/open-mercato.svg'
  const alt = logo?.alt ?? ''
  if (darkLogo?.src) {
    return (
      <>
        <Image
          src={src}
          alt={alt}
          width={size}
          height={size}
          className="dark:hidden object-contain"
          priority={priority}
          unoptimized={unoptimized ? true : undefined}
        />
        <Image
          src={darkLogo.src}
          alt={darkLogo.alt ?? alt}
          width={size}
          height={size}
          className="hidden dark:block object-contain"
          priority={priority}
          unoptimized={unoptimized ? true : undefined}
        />
      </>
    )
  }
  return (
    <Image
      src={src}
      alt={alt}
      width={size}
      height={size}
      className={logo?.src ? 'object-contain' : ''}
      priority={priority}
      unoptimized={unoptimized ? true : undefined}
    />
  )
}

function PortalEventBridgeMount() {
  usePortalEventBridge()
  return null
}

/* ---- Inline SVG icons ---- */

function MenuIcon({ className }: { className?: string }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <line x1="4" x2="20" y1="12" y2="12" /><line x1="4" x2="20" y1="6" y2="6" /><line x1="4" x2="20" y1="18" y2="18" />
    </svg>
  )
}

function XIcon({ className }: { className?: string }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <path d="M18 6 6 18" /><path d="m6 6 12 12" />
    </svg>
  )
}

function LogOutIcon({ className }: { className?: string }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><polyline points="16 17 21 12 16 7" /><line x1="21" x2="9" y1="12" y2="12" />
    </svg>
  )
}

/* ---- Sidebar nav item ---- */

function SidebarNavItem({
  item,
  active,
  t,
  onClick,
}: {
  item: MergedMenuItem
  active: boolean
  t: (key: string, fallback?: string) => string
  onClick?: () => void
}) {
  const label = item.labelKey ? t(item.labelKey, item.label) : item.label
  if (!label) return null

  const cls = [
    'flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors',
    active
      ? 'bg-foreground text-background'
      : 'text-muted-foreground hover:bg-muted hover:text-foreground',
  ].join(' ')

  if (item.href) {
    return (
      <Link href={item.href} className={cls} data-menu-item-id={item.id} onClick={onClick}>
        {label}
      </Link>
    )
  }
  if (item.onClick) {
    return (
      <button type="button" className={cls} data-menu-item-id={item.id} onClick={() => { item.onClick?.(); onClick?.() }}>
        {label}
      </button>
    )
  }
  return null
}

function SidebarNavSkeleton() {
  return (
    <div className="flex flex-col gap-2 px-3 py-1" data-testid="portal-nav-loading">
      <Skeleton className="h-9 w-full rounded-lg" />
      <Skeleton className="h-9 w-11/12 rounded-lg" />
      <Skeleton className="h-9 w-5/6 rounded-lg" />
      <Skeleton className="h-9 w-10/12 rounded-lg" />
    </div>
  )
}

/* ---- User initials avatar ---- */

function UserAvatar({ name, className }: { name?: string; className?: string }) {
  const initials = name
    ? name.split(' ').map((w) => w[0]).slice(0, 2).join('').toUpperCase()
    : '?'
  return (
    <div className={`flex items-center justify-center rounded-full bg-foreground text-overline font-semibold text-background ${className ?? 'size-8'}`}>
      {initials}
    </div>
  )
}

/* ---- Try reading from PortalContext ---- */

function useOptionalPortalContext() {
  try {
    return usePortalContext()
  } catch {
    return null
  }
}

/* ================================================================== */
/*  PortalShell                                                       */
/* ================================================================== */

/**
 * Portal layout shell.
 *
 * When a `PortalProvider` is mounted in a parent layout, PortalShell reads
 * auth/tenant state from context — no re-fetching on navigation. Props are
 * used as overrides or for public pages that don't have a context.
 */
export function PortalShell({
  children,
  orgSlug: orgSlugProp,
  organizationName: orgNameProp,
  logo,
  branding,
  authenticated: authenticatedProp,
  onLogout: onLogoutProp,
  enableEventBridge = false,
  userName: userNameProp,
  userEmail: userEmailProp,
}: PortalShellProps) {
  const t = useT()
  const pathname = usePathname()
  const [mobileOpen, setMobileOpen] = useState(false)

  // Read from context when available (persists across navigations)
  const portalCtx = useOptionalPortalContext()

  // Resolve values: context takes priority, props are fallback/override
  const orgSlug = portalCtx?.orgSlug ?? orgSlugProp
  const orgName = portalCtx?.tenant.organizationName ?? orgNameProp
  const showPublicAuthLinks = !portalCtx || (
    !portalCtx.tenant.loading && !portalCtx.tenant.error
    && !!portalCtx.tenant.tenantId && !!portalCtx.tenant.organizationId
  )
  const user = portalCtx?.auth.user ?? null
  // A context user wins over the prop. The layout that supplies `authenticated`
  // sits above the [...slug] segment, so a client-side navigation never re-runs
  // it and the prop can describe the route the visitor arrived on rather than
  // the one being rendered. Trusting a stale `false` there painted the
  // logged-out header over authenticated content (#5678).
  const authenticated = !!user || (authenticatedProp ?? false)
  const onLogout = onLogoutProp ?? portalCtx?.auth.logout
  const userName = userNameProp ?? user?.displayName
  const userEmail = userEmailProp ?? user?.email

  const { items: injectedMainItems } = usePortalInjectedMenuItems('menu:portal:sidebar:main')
  const { items: injectedAccountItems } = usePortalInjectedMenuItems('menu:portal:sidebar:account')

  const portalHome = orgSlug ? `/${orgSlug}/portal` : '/portal'
  const loginHref = orgSlug ? `/${orgSlug}/portal/login` : '/portal/login'
  const signupHref = orgSlug ? `/${orgSlug}/portal/signup` : '/portal/signup'
  // Always use the resolved tenant product name or organization name from the database.
  // Fall back to the generic portal title — never display the raw slug.
  const headerTitle = branding?.productName || orgName || t('portal.title', 'Customer Portal')
  const resolvedLogo: ShellLogo | undefined = branding?.logo?.src
    ? {
        ...branding.logo,
        alt: branding.logo.alt ?? t('appShell.brandLogoAlt', headerTitle, { productName: headerTitle }),
      }
    : logo
  const resolvedDarkLogo: ShellLogo | undefined = branding?.logo?.src && branding?.darkLogo?.src
    ? branding.darkLogo
    : undefined
  const logoUnoptimized = Boolean(branding?.logo?.src || branding?.darkLogo?.src)

  const closeMobile = useCallback(() => setMobileOpen(false), [])

  const [autoNavGroups, setAutoNavGroups] = useState<PortalNavGroup[]>([])
  const [isNavLoading, setIsNavLoading] = useState(authenticated)
  useEffect(() => {
    if (!authenticated) {
      setAutoNavGroups([])
      setIsNavLoading(false)
      return
    }
    let cancelled = false
    setIsNavLoading(true)
    const load = async () => {
      try {
        const { ok, result } = await apiCall<{ ok: boolean; groups?: PortalNavGroup[] }>(
          '/api/customer_accounts/portal/nav',
        )
        if (cancelled || !ok || !result?.ok) return
        setAutoNavGroups(Array.isArray(result.groups) ? result.groups : [])
      } catch {
        if (!cancelled) setAutoNavGroups([])
      } finally {
        if (!cancelled) setIsNavLoading(false)
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [authenticated])

  const mergedNavItems = useMemo(() => {
    if (!authenticated) return []
    const discovered = autoNavGroups.find((g) => g.id === 'main')?.items ?? []
    const builtIn = discovered.map((item) => ({
      id: item.id,
      labelKey: item.labelKey,
      label: item.label,
      href: item.href,
    }))
    return mergeMenuItems(builtIn, injectedMainItems)
  }, [authenticated, autoNavGroups, injectedMainItems])

  const mergedAccountItems = useMemo(() => {
    if (!authenticated) return []
    const discovered = autoNavGroups.find((g) => g.id === 'account')?.items ?? []
    const builtIn = discovered.map((item) => ({
      id: item.id,
      labelKey: item.labelKey,
      label: item.label,
      href: item.href,
    }))
    return mergeMenuItems(builtIn, injectedAccountItems)
  }, [authenticated, autoNavGroups, injectedAccountItems])

  const shouldRenderMainNav = isNavLoading || mergedNavItems.length > 0
  const shouldRenderAccountNav = mergedAccountItems.length > 0
  const shouldRenderNav = shouldRenderMainNav || shouldRenderAccountNav

  /* ---- PUBLIC LAYOUT ---- */
  if (!authenticated) {
    return (
      <div className="flex min-h-svh flex-col bg-background" data-portal-handle={PORTAL_SHELL_HANDLE}>
        <header className="sticky top-0 z-sticky border-b bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/80" data-portal-handle={PORTAL_HEADER_HANDLE}>
          <div className="mx-auto flex h-16 w-full max-w-screen-lg items-center justify-between px-6">
            {/* A plain anchor, not a client-side Link: for a signed-in customer on a public
                auth route the root is across the public/authenticated boundary, and only a
                full page load re-runs the layout that hands the session back (#6362). */}
            <a href={portalHome} className="flex items-center gap-2.5 text-foreground transition hover:opacity-80" aria-label={headerTitle}>
              <PortalBrandLogo logo={resolvedLogo} darkLogo={resolvedDarkLogo} size={28} priority unoptimized={logoUnoptimized} />
              <span className="text-base font-semibold tracking-tight">{headerTitle}</span>
            </a>
            {showPublicAuthLinks ? (
              <nav aria-label="Primary" className="flex items-center gap-1">
                <Button asChild variant="ghost" size="sm" className="text-sm">
                  <Link href={loginHref}>{t('portal.nav.login', 'Log In')}</Link>
                </Button>
                <Button asChild size="sm" className="rounded-lg text-sm">
                  <Link href={signupHref}>{t('portal.nav.signup', 'Sign Up')}</Link>
                </Button>
              </nav>
            ) : null}
          </div>
        </header>

        <main className="flex-1">
          <div className="mx-auto flex w-full max-w-screen-lg flex-col gap-8 px-6 py-12 sm:py-20">
            {children}
          </div>
        </main>

        <footer className="border-t" data-portal-handle={PORTAL_FOOTER_HANDLE}>
          <div className="mx-auto flex w-full max-w-screen-lg items-center justify-between px-6 py-6">
            <a href={portalHome} className="flex items-center gap-2 text-muted-foreground transition hover:text-foreground">
              <PortalBrandLogo logo={resolvedLogo} darkLogo={resolvedDarkLogo} size={20} unoptimized={logoUnoptimized} />
              <span className="text-sm font-medium text-foreground">{headerTitle}</span>
            </a>
            <p className="text-xs text-muted-foreground">
              {t('portal.footer.copyright', '\u00A9 {year} All rights reserved.', { year: new Date().getFullYear() })}
            </p>
          </div>
        </footer>
      </div>
    )
  }

  /* ---- AUTHENTICATED LAYOUT ---- */

  const sidebarContent = (
    <div className="flex h-full flex-col" data-portal-handle={PORTAL_SIDEBAR_HANDLE}>
      <div className="flex h-16 items-center gap-2.5 border-b px-5">
        <Link href={portalHome} className="flex items-center gap-2.5 text-foreground transition hover:opacity-80" aria-label={headerTitle}>
          <PortalBrandLogo logo={resolvedLogo} darkLogo={resolvedDarkLogo} size={22} unoptimized={logoUnoptimized} />
          <span className="text-sm font-semibold tracking-tight truncate">{headerTitle}</span>
        </Link>
      </div>

      <div
        className="hidden"
        data-testid="portal-nav-ready"
        data-ready={isNavLoading ? 'false' : 'true'}
        aria-hidden="true"
      />

      {shouldRenderNav ? (
        <nav aria-label="Portal navigation" className="flex-1 overflow-y-auto px-3 py-5">
          {shouldRenderMainNav ? (
            <>
              <p className="mb-2 px-3 text-overline font-semibold uppercase tracking-widest text-muted-foreground">
                {t('portal.nav.home', 'Portal')}
              </p>
              {isNavLoading ? (
                <SidebarNavSkeleton />
              ) : (
                <div className="flex flex-col gap-0.5">
                  {mergedNavItems.map((item) => (
                    <SidebarNavItem
                      key={item.id}
                      item={item}
                      active={isNavPathActive(pathname, item.href)}
                      t={t}
                      onClick={closeMobile}
                    />
                  ))}
                </div>
              )}
            </>
          ) : null}

          {shouldRenderAccountNav ? (
            <div className={shouldRenderMainNav ? 'mt-8' : ''}>
              <p className="mb-2 px-3 text-overline font-semibold uppercase tracking-widest text-muted-foreground">
                {t('portal.nav.account', 'Account')}
              </p>
              <div className="flex flex-col gap-0.5">
                {mergedAccountItems.map((item) => (
                  <SidebarNavItem
                    key={item.id}
                    item={item}
                    active={isNavPathActive(pathname, item.href)}
                    t={t}
                    onClick={closeMobile}
                  />
                ))}
              </div>
            </div>
          ) : null}
        </nav>
      ) : null}

      <div className="border-t px-3 py-3">
        <div className="flex items-center gap-2.5 rounded-lg px-3 py-2">
          <UserAvatar name={userName} className="size-8" />
          <div className="min-w-0 flex-1">
            {userName ? (
              <p className="truncate text-sm font-medium leading-tight">{userName}</p>
            ) : (
              <div className="h-4 w-24 animate-pulse rounded bg-muted" />
            )}
            {userEmail ? (
              <p className="truncate text-overline text-muted-foreground">{userEmail}</p>
            ) : (
              <div className="mt-1 h-3 w-32 animate-pulse rounded bg-muted" />
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={onLogout}
          className="mt-0.5 flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          data-portal-handle={PORTAL_USER_MENU_HANDLE}
          data-menu-item-id="portal-logout"
        >
          <LogOutIcon className="size-4" />
          {t('portal.nav.logout', 'Log Out')}
        </button>
      </div>
    </div>
  )

  return (
    <div className="flex min-h-svh bg-background" data-portal-handle={PORTAL_SHELL_HANDLE}>
      {enableEventBridge ? <PortalEventBridgeMount /> : null}

      <aside className="hidden w-[240px] shrink-0 border-r lg:block">
        {sidebarContent}
      </aside>

      {mobileOpen ? (
        <div className="fixed inset-0 z-modal lg:hidden">
          <div className="absolute inset-0 bg-black/20 backdrop-blur-sm" onClick={closeMobile} />
          <aside className="relative z-10 h-full w-[280px] bg-background shadow-2xl">
            <div className="absolute right-3 top-4 z-20">
              <IconButton variant="ghost" size="sm" type="button" onClick={closeMobile} aria-label="Close menu">
                <XIcon className="size-4" />
              </IconButton>
            </div>
            {sidebarContent}
          </aside>
        </div>
      ) : null}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-16 items-center justify-between border-b px-4 lg:px-8" data-portal-handle={PORTAL_HEADER_HANDLE}>
          <div className="flex items-center gap-3">
            <IconButton variant="ghost" size="sm" type="button" onClick={() => setMobileOpen(true)} className="lg:hidden" aria-label="Open menu">
              <MenuIcon className="size-5" />
            </IconButton>
          </div>
          <div className="flex items-center gap-3">
            <PortalNotificationBell t={t} />
          </div>
        </header>

        <main className="flex-1 overflow-y-auto">
          <div className="w-full px-4 py-6 lg:px-8 lg:py-8">
            {children}
          </div>
        </main>

        <footer className="border-t px-4 py-4 lg:px-8" data-portal-handle={PORTAL_FOOTER_HANDLE}>
          <p className="text-overline text-muted-foreground">
            {t('portal.footer.copyright', '\u00A9 {year} All rights reserved.', { year: new Date().getFullYear() })}
          </p>
        </footer>
      </div>
    </div>
  )
}

export default PortalShell

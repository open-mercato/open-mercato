'use client'
import * as React from 'react'
import { createPortal } from 'react-dom'
import Link from 'next/link'
import { User, LogOut, Bell, Moon, Sun, Globe, Key, Check, ChevronRight } from 'lucide-react'
import { useT, useLocale, useSupportedLocales } from '@open-mercato/shared/lib/i18n/context'
import type { Locale } from '@open-mercato/shared/lib/i18n/config'
import { resolveLocaleLabel } from '@open-mercato/shared/lib/i18n/locale-label'
import { useTheme } from '@open-mercato/ui/theme'
import { cn } from '@open-mercato/shared/lib/utils'
import { useIsomorphicLayoutEffect } from '@open-mercato/ui/hooks/useIsomorphicLayoutEffect'
import { IconButton } from '../primitives/icon-button'
import { Switch } from '../primitives/switch'
import { useInjectedMenuItems } from './injection/useInjectedMenuItems'
import { mergeMenuItems, type MergedMenuItem } from './injection/mergeMenuItems'
import { resolveInjectedIcon } from './injection/resolveInjectedIcon'
import { InjectionSpot } from './injection/InjectionSpot'
import { BACKEND_TOPBAR_PROFILE_MENU_INJECTION_SPOT_ID } from './injection/spotIds'

const TABBABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]',
  '[contenteditable="true"]',
].join(', ')

// The menu is portaled to the end of <body>, so the browser's own Tab would
// leave it for the browser chrome. Continue the tab sequence from the trigger
// instead, as if Tab had been pressed there.
function focusPastTrigger(trigger: HTMLElement, backwards: boolean, menu: HTMLElement | null) {
  const tabbables = Array.from(document.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR)).filter(
    (element) =>
      element.tabIndex >= 0 &&
      !(menu && menu.contains(element)) &&
      !element.closest('[inert], [hidden]'),
  )
  const triggerIndex = tabbables.indexOf(trigger)
  if (triggerIndex >= 0) {
    const candidates = backwards ? tabbables.slice(0, triggerIndex).reverse() : tabbables.slice(triggerIndex + 1)
    for (const candidate of candidates) {
      candidate.focus()
      if (document.activeElement === candidate) return
    }
  }
  trigger.focus()
}

export type ProfileDropdownProps = {
  email?: string
  displayName?: string
  changePasswordHref?: string
  notificationsHref?: string
}

export function ProfileDropdown({
  email,
  displayName,
  changePasswordHref = '/backend/profile/change-password',
  notificationsHref,
}: ProfileDropdownProps) {
  const t = useT()
  const currentLocale = useLocale()
  const supportedLocales = useSupportedLocales()
  const { resolvedTheme, setTheme } = useTheme()
  const [open, setOpen] = React.useState(false)
  const [languageOpen, setLanguageOpen] = React.useState(false)
  const [mounted, setMounted] = React.useState(false)
  const buttonRef = React.useRef<HTMLButtonElement>(null)
  const menuRef = React.useRef<HTMLDivElement>(null)
  const languageButtonRef = React.useRef<HTMLButtonElement>(null)
  const [menuPosition, setMenuPosition] = React.useState<{ top: number; right: number } | null>(null)
  const { items: injectedItems } = useInjectedMenuItems('menu:topbar:profile-dropdown')

  React.useEffect(() => {
    setMounted(true)
  }, [])

  // Position the portaled menu under the trigger. Rendering the menu in a body
  // portal keeps it out of the sticky header's backdrop-blur stacking context so
  // it always paints above page content such as the DataTable sticky Actions column.
  useIsomorphicLayoutEffect(() => {
    if (!open) {
      setMenuPosition(null)
      return
    }
    const updatePosition = () => {
      const trigger = buttonRef.current
      if (!trigger) return
      const rect = trigger.getBoundingClientRect()
      setMenuPosition({
        top: rect.bottom + 8,
        right: Math.max(0, window.innerWidth - rect.right),
      })
    }
    updatePosition()
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [open])

  const isDark = resolvedTheme === 'dark'

  // The stops the keyboard walks through: every tabbable element in the menu,
  // minus anything nested inside a menu item, which the item itself operates.
  const getFocusableItems = React.useCallback((): HTMLElement[] => {
    const menu = menuRef.current
    if (!menu) return []
    return Array.from(
      menu.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])'),
    ).filter((element) => !element.parentElement?.closest('[role^="menuitem"]'))
  }, [])

  // Move focus into the menu once the portal has rendered. The menu sits at the
  // end of <body>, so without this a keyboard user had to Tab through the whole
  // page to reach the first item. The ref keeps a later reposition (scroll,
  // resize) from pulling focus back to the first item.
  const focusedOnOpenRef = React.useRef(false)
  React.useEffect(() => {
    if (!open) {
      focusedOnOpenRef.current = false
      return
    }
    if (!menuPosition || focusedOnOpenRef.current) return
    focusedOnOpenRef.current = true
    getFocusableItems()[0]?.focus()
  }, [open, menuPosition, getFocusableItems])

  // Close on click outside
  React.useEffect(() => {
    if (!open) return
    function handleClick(event: MouseEvent) {
      if (
        menuRef.current &&
        !menuRef.current.contains(event.target as Node) &&
        buttonRef.current &&
        !buttonRef.current.contains(event.target as Node)
      ) {
        setOpen(false)
        setLanguageOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [open])

  // Close on Escape; move between items with the arrow keys, Home and End;
  // Tab and Shift+Tab close the menu and continue from the trigger.
  React.useEffect(() => {
    if (!open) return
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        if (languageOpen) {
          setLanguageOpen(false)
          languageButtonRef.current?.focus()
        } else {
          setOpen(false)
          buttonRef.current?.focus()
        }
        return
      }
      // The listener is on `document`, so only act while focus is in the menu
      // or on its trigger; keys typed elsewhere on the page are left alone.
      const active = document.activeElement
      const focusWithin = Boolean(
        active && (menuRef.current?.contains(active) || active === buttonRef.current),
      )
      if (!focusWithin) return
      if (event.key === 'Tab') {
        const trigger = buttonRef.current
        if (!trigger) return
        event.preventDefault()
        setOpen(false)
        setLanguageOpen(false)
        focusPastTrigger(trigger, event.shiftKey, menuRef.current)
        return
      }
      const focusables = getFocusableItems()
      if (!focusables.length) return
      const activeIndex = focusables.indexOf(active as HTMLElement)
      const lastIndex = focusables.length - 1
      let nextIndex: number
      switch (event.key) {
        case 'ArrowDown':
          nextIndex = activeIndex < 0 || activeIndex === lastIndex ? 0 : activeIndex + 1
          break
        case 'ArrowUp':
          nextIndex = activeIndex <= 0 ? lastIndex : activeIndex - 1
          break
        case 'Home':
          nextIndex = 0
          break
        case 'End':
          nextIndex = lastIndex
          break
        default:
          return
      }
      event.preventDefault()
      focusables[nextIndex]?.focus()
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [open, languageOpen, getFocusableItems])

  const handleThemeToggle = () => {
    setTheme(isDark ? 'light' : 'dark')
  }

  const handleLocaleChange = async (locale: Locale) => {
    try {
      await fetch('/api/auth/locale', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ locale }),
      })
      window.location.reload()
    } catch {}
  }

  // Unified row class — every menu item uses this for perfectly aligned layout.
  // h-9 keeps all rows the same height regardless of whether they have a trailing element.
  const menuItemClass = cn(
    'group flex h-9 w-full items-center gap-3 rounded-md px-2.5 text-start text-sm text-foreground',
    'transition-colors hover:bg-muted/60 focus:outline-none focus-visible:bg-muted/60',
    'cursor-pointer',
  )
  const menuIconClass = 'size-4 shrink-0 text-muted-foreground group-hover:text-foreground'

  const resolveMenuLabel = React.useCallback(
    (item: Pick<MergedMenuItem, 'id' | 'label' | 'labelKey'>): string => {
      if (item.labelKey && item.label) return t(item.labelKey, item.label)
      if (item.labelKey) return t(item.labelKey, item.id)
      if (item.label && item.label.includes('.')) return t(item.label, item.id)
      return item.label ?? item.id
    },
    [t],
  )

  const builtInMenuItems = React.useMemo(
    () => {
      const items: Array<{ id: string; separator?: boolean }> = [{ id: 'change-password' }]
      if (notificationsHref) items.push({ id: 'notifications' })
      items.push({ id: 'theme-toggle', separator: true }, { id: 'language' }, { id: 'sign-out', separator: true })
      return items
    },
    [notificationsHref],
  )

  const mergedMenuItems = React.useMemo(
    () => mergeMenuItems(builtInMenuItems, injectedItems),
    [builtInMenuItems, injectedItems],
  )
  const injectionContext = React.useMemo(
    () => ({
      email,
      displayName,
      locale: currentLocale,
    }),
    [currentLocale, displayName, email],
  )

  const renderInjectedItem = React.useCallback(
    (item: MergedMenuItem) => {
      const label = resolveMenuLabel(item)
      const icon = resolveInjectedIcon(item.icon)
      const inner = (
        <>
          <span className={menuIconClass}>{icon}</span>
          <span className="flex-1 truncate">{label}</span>
        </>
      )
      if (item.href) {
        return (
          <Link
            key={item.id}
            href={item.href}
            className={menuItemClass}
            role="menuitem"
            data-menu-item-id={item.id}
            onClick={() => setOpen(false)}
          >
            {inner}
          </Link>
        )
      }
      return (
        <button
          key={item.id}
          type="button"
          className={menuItemClass}
          role="menuitem"
          data-menu-item-id={item.id}
          onClick={() => {
            item.onClick?.()
            setOpen(false)
          }}
        >
          {inner}
        </button>
      )
    },
    [menuItemClass, menuIconClass, resolveMenuLabel],
  )

  const renderBuiltInItem = React.useCallback(
    (id: string) => {
      if (id === 'change-password') {
        return (
          <Link
            key={id}
            href={changePasswordHref}
            className={menuItemClass}
            role="menuitem"
            onClick={() => setOpen(false)}
          >
            <Key className={menuIconClass} />
            <span className="flex-1 truncate">{t('ui.profileMenu.changePassword', 'Change Password')}</span>
          </Link>
        )
      }

      if (id === 'notifications' && notificationsHref) {
        return (
          <Link
            key={id}
            href={notificationsHref}
            className={menuItemClass}
            role="menuitem"
            onClick={() => setOpen(false)}
          >
            <Bell className={menuIconClass} />
            <span className="flex-1 truncate">{t('ui.profileMenu.notifications', 'Notification Preferences')}</span>
          </Link>
        )
      }

      if (id === 'theme-toggle') {
        if (!mounted) return null
        return (
          <div
            key={id}
            className={cn(menuItemClass, 'justify-between')}
            role="menuitemcheckbox"
            aria-checked={isDark}
            onClick={handleThemeToggle}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                handleThemeToggle()
              }
            }}
            tabIndex={0}
          >
            <span className="flex flex-1 items-center gap-3">
              {isDark ? <Moon className={menuIconClass} /> : <Sun className={menuIconClass} />}
              <span className="flex-1 truncate">{t('ui.profileMenu.theme', 'Theme')}</span>
            </span>
            {/* The row is the control. The switch only draws its state: it is
                inert and hidden from assistive technology, so it cannot take
                focus or clicks and the row stays one target, not two. The
                negative tabindex and pointer-events cover React 18 hosts,
                which drop the inert prop. */}
            <span inert aria-hidden="true" className="pointer-events-none inline-flex">
              <Switch checked={isDark} tabIndex={-1} />
            </span>
          </div>
        )
      }

      if (id === 'language') {
        return (
          <div key={id} className="contents">
            <button
              ref={languageButtonRef}
              type="button"
              className={menuItemClass}
              role="menuitem"
              onClick={() => setLanguageOpen(!languageOpen)}
              aria-expanded={languageOpen}
            >
              <Globe className={menuIconClass} />
              <span className="truncate">{t('ui.profileMenu.language', 'Language')}</span>
              <span className="text-xs text-muted-foreground">{resolveLocaleLabel(currentLocale)}</span>
              <ChevronRight
                className={cn(
                  'ml-auto size-3.5 shrink-0 text-muted-foreground transition-transform',
                  languageOpen && 'rotate-90',
                )}
                aria-hidden="true"
              />
            </button>
            {languageOpen && (
              <div className="ml-7 mr-1 flex flex-col gap-0.5 border-l pl-2 py-1">
                {supportedLocales.map((locale) => (
                  <button
                    key={locale}
                    type="button"
                    className={cn(
                      'flex h-8 w-full items-center justify-between gap-2 rounded-md px-2 text-sm transition-colors hover:bg-muted/60 focus:outline-none focus-visible:bg-muted/60',
                      locale === currentLocale ? 'font-medium text-foreground' : 'text-muted-foreground',
                    )}
                    onClick={() => handleLocaleChange(locale)}
                  >
                    <span className="truncate">{resolveLocaleLabel(locale)}</span>
                    {locale === currentLocale && <Check className="size-3.5 shrink-0 text-accent-indigo" aria-hidden="true" />}
                  </button>
                ))}
              </div>
            )}
          </div>
        )
      }

      if (id === 'sign-out') {
        return (
          <form key={id} action="/api/auth/logout" method="POST">
            <button
              type="submit"
              className={menuItemClass}
              role="menuitem"
            >
              <LogOut className={menuIconClass} />
              <span className="flex-1 truncate text-left">{t('ui.userMenu.logout', 'Sign Out')}</span>
            </button>
          </form>
        )
      }

      return null
    },
    [
      changePasswordHref,
      currentLocale,
      handleThemeToggle,
      isDark,
      languageOpen,
      menuItemClass,
      menuIconClass,
      mounted,
      notificationsHref,
      t,
    ],
  )

  return (
    <div className="relative">
      <IconButton
        ref={buttonRef}
        variant="ghost"
        size="sm"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-haspopup="menu"
        data-testid="profile-dropdown-trigger"
        title={email || t('ui.userMenu.userFallback', 'User')}
      >
        <User className="size-4" />
      </IconButton>

      {open && menuPosition && typeof document !== 'undefined' && createPortal(
        <div
          ref={menuRef}
          className="fixed z-popover w-64 overflow-hidden rounded-lg border bg-popover p-0 shadow-lg"
          style={{ top: menuPosition.top, right: menuPosition.right }}
          role="menu"
          data-testid="profile-dropdown"
        >
          {/* User info header */}
          {(displayName || email) && (
            <div className="flex items-center gap-3 border-b bg-muted/30 px-3 py-3">
              <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent-indigo/10 text-accent-indigo">
                <User className="size-4" aria-hidden="true" />
              </div>
              <div className="flex min-w-0 flex-1 flex-col">
                {displayName ? (
                  <span className="truncate text-sm font-medium leading-5 text-foreground">{displayName}</span>
                ) : null}
                {email ? (
                  <span className={cn(
                    'truncate text-xs leading-4',
                    displayName ? 'text-muted-foreground' : 'text-foreground font-medium',
                  )}>
                    {email}
                  </span>
                ) : null}
                {!displayName && email ? (
                  <span className="truncate text-overline uppercase tracking-wider text-muted-foreground">
                    {t('ui.userMenu.loggedInAs', 'Logged in')}
                  </span>
                ) : null}
              </div>
            </div>
          )}

          <div className="flex flex-col p-1.5">
            {mergedMenuItems.map((item) => (
              <React.Fragment key={item.id}>
                {item.separator ? <div className="my-1 h-px bg-border" aria-hidden="true" /> : null}
                {item.source === 'injected'
                  ? (item.href || item.onClick || item.label || item.labelKey ? renderInjectedItem(item) : null)
                  : renderBuiltInItem(item.id)}
              </React.Fragment>
            ))}
            <div
              role="presentation"
              onClick={(event) => {
                if (event.target instanceof Element && event.target.closest('[role="menuitem"]')) {
                  setOpen(false)
                }
              }}
            >
              <InjectionSpot
                spotId={BACKEND_TOPBAR_PROFILE_MENU_INJECTION_SPOT_ID}
                context={injectionContext}
              />
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}

"use client"
import * as React from 'react'
import { createContext, useContext } from 'react'
import Link from 'next/link'
import Image from 'next/image'
import { ChevronDown, ChevronLeft, Home, PanelLeftClose, PanelLeftOpen, Search, X } from 'lucide-react'
import { useIsomorphicLayoutEffect } from '@open-mercato/ui/hooks/useIsomorphicLayoutEffect'
import { Button } from '../primitives/button'
import {
  Breadcrumb as BreadcrumbNav,
  BreadcrumbEllipsis,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '../primitives/breadcrumb'
import { IconButton } from '../primitives/icon-button'
import { Input } from '../primitives/input'
import { SearchInput } from '../primitives/search-input'
import { Checkbox } from '../primitives/checkbox'
import { Separator } from '../primitives/separator'
import { FlashMessages } from './FlashMessages'
import { QueryProvider } from '../theme/QueryProvider'
import { useBrandStyle } from '../theme/useBrandStyle'
import { usePathname, useSearchParams } from 'next/navigation'
import { apiCall } from './utils/apiCall'
import { LastOperationBanner } from './operations/LastOperationBanner'
import { RecordConflictBanner } from './conflicts/RecordConflictBanner'
import { dismissRecordConflict } from './conflicts/store'
import { ProgressTopBar } from './progress/ProgressTopBar'
import { PartialIndexBanner } from './indexes/PartialIndexBanner'
import { OrganizationScopeBoundary } from './OrganizationScopeBoundary'
import { ClientBulkOperationSwitchGuard } from './ClientBulkOperationSwitchGuard'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { slugifySidebarId } from '@open-mercato/shared/modules/navigation/sidebarPreferences'
import type { BackendChromeBrand } from '@open-mercato/shared/modules/navigation/backendChrome'
import { projectTenantBrandingToChromeBrand } from '@open-mercato/shared/lib/branding/projection'
import { readVersionedPreference, writeVersionedPreference } from '@open-mercato/shared/lib/browser/versionedPreference'
import { cloneSidebarGroups } from './sidebar/customization-helpers'
import type { SectionNavGroup } from './section-page/types'
import { InjectionSpot } from './injection/InjectionSpot'
import { useNavBadge } from './nav/navBadges'
import {
  BackendRecordInjectionContextProvider,
  type RecordInjectionContext,
} from './injection/recordContext'
import type { InjectionMenuItem } from '@open-mercato/shared/modules/widgets/injection'
import { LEGACY_GLOBAL_MUTATION_INJECTION_SPOT_ID } from './injection/mutationEvents'
import { mergeMenuItems } from './injection/mergeMenuItems'
import { useInjectedMenuItems } from './injection/useInjectedMenuItems'
import { resolveInjectedIcon } from './injection/resolveInjectedIcon'
import { useEventBridge } from './injection/eventBridge'
import { StatusBadgeInjectionSpot } from './injection/StatusBadgeInjectionSpot'
import { UmesDevToolsPanel } from './devtools'
import { AiDockProvider } from '../ai/AiDock'
import { AiChatSessionsProvider } from '../ai/AiChatSessions'
import { AiAssistantLauncher } from '../ai/AiAssistantLauncher'
import { BackendChromeProvider, useBackendChrome } from './BackendChromeProvider'
import { APP_SHELL_SUBHEADER_SLOT_ID } from './appShellSlots'
import {
  BACKEND_LAYOUT_FOOTER_INJECTION_SPOT_ID,
  BACKEND_LAYOUT_TOP_INJECTION_SPOT_ID,
  BACKEND_RECORD_CURRENT_INJECTION_SPOT_ID,
  BACKEND_SIDEBAR_FOOTER_INJECTION_SPOT_ID,
  BACKEND_SIDEBAR_TOP_INJECTION_SPOT_ID,
  BACKEND_SIDEBAR_NAV_FOOTER_INJECTION_SPOT_ID,
  BACKEND_SIDEBAR_NAV_INJECTION_SPOT_ID,
  BACKEND_TOPBAR_ACTIONS_INJECTION_SPOT_ID,
  GLOBAL_HEADER_STATUS_INDICATORS_INJECTION_SPOT_ID,
  GLOBAL_SIDEBAR_STATUS_BADGES_INJECTION_SPOT_ID,
  BACKEND_NAV_BADGES_INJECTION_SPOT_ID,
} from './injection/spotIds'

// Versioned-envelope discriminator for the persisted sidebar open/closed group
// map. This is a structured value (a record), so it carries a version so future
// shape changes can migrate or safely discard stale data; legacy bare
// `Record<string, boolean>` values are migrated forward on the next write. The
// neighbouring `om:sidebarCollapsed` / `om:progress:expanded` flags are trivial
// scalar booleans and deliberately stay raw (see their write sites). See
// `@open-mercato/shared/lib/browser/versionedPreference`.
const SIDEBAR_OPEN_GROUPS_KEY = 'om:sidebarOpenGroups'
const SIDEBAR_OPEN_GROUPS_VERSION = 1

function isBooleanRecord(value: unknown): value is Record<string, boolean> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value as Record<string, unknown>).every((entry) => typeof entry === 'boolean')
  )
}

export type ShellLogo = {
  src: string
  alt?: string
  preserveAspectRatio?: boolean
}

export type AppShellProps = {
  productName?: string
  logo?: ShellLogo
  /**
   * Authoritative SSR-resolved tenant branding identity (pass explicit `null` when
   * the server resolved no tenant identity so cached or delayed nav responses never
   * overwrite SSR state). Omit (`undefined`) only for callers that rely on nav fallback.
   */
  initialBrand?: BackendChromeBrand | null
  email?: string
  groups: {
    id?: string
    name: string
    defaultName?: string
    items: {
      id?: string
      href: string
      title: string
      defaultTitle?: string
      icon?: React.ReactNode
      iconName?: string
      iconMarkup?: string
      enabled?: boolean
      hidden?: boolean
      pageContext?: 'main' | 'admin' | 'settings' | 'profile'
      children?: {
        id?: string
        href: string
        title: string
        defaultTitle?: string
        icon?: React.ReactNode
        iconName?: string
        iconMarkup?: string
        enabled?: boolean
        hidden?: boolean
        pageContext?: 'main' | 'admin' | 'settings' | 'profile'
      }[]
    }[]
  }[]
  children: React.ReactNode
  rightHeaderSlot?: React.ReactNode
  sidebarCollapsedDefault?: boolean
  currentTitle?: string
  breadcrumb?: Array<{ label: string; href?: string }>
  // Optional: full admin nav API to refresh sidebar client-side
  adminNavApi?: string
  version?: string
  settingsSectionTitle?: string
  settingsPathPrefixes?: string[]
  settingsSections?: SectionNavGroup[]
  profileSections?: SectionNavGroup[]
  profileSectionTitle?: string
  profilePathPrefixes?: string[]
  mobileSidebarSlot?: React.ReactNode
  /**
   * Hide the backend footer status bar (app version + terms/privacy links).
   * Intended for app developers and whitelabel/embedded deployments that want to
   * suppress the footer entirely. Defaults to `false` (footer shown).
   */
  hideFooter?: boolean
  /**
   * Embedded layout mode for hosting the backoffice inside another application
   * (for example a same-origin iframe that drives a guided tour). Hides the
   * sidebars, the mobile menu, the account area of the top bar and the footer,
   * while page content, injection spots and the guided-tour runtime keep working.
   * Resolved per browser session by the host app, never per user. Defaults to `false`.
   */
  embedded?: boolean
  /**
   * How long (ms) to keep successfully completed progress operations visible
   * before auto-hiding. Pass `false` or `0` to disable. Defaults to 10 000 ms.
   */
  progressCompletedAutoHideMs?: number | false
}

type Breadcrumb = Array<{ label: string; href?: string }>

type SidebarGroup = AppShellProps['groups'][number]
type SidebarItem = SidebarGroup['items'][number]

function convertInjectedMenuItemToSidebarItem(item: InjectionMenuItem, title: string): SidebarItem | null {
  if (!item.href) return null
  return {
    id: item.id,
    href: item.href,
    title,
    defaultTitle: title,
    icon: resolveInjectedIcon(item.icon) ?? undefined,
    iconName: item.icon,
    enabled: true,
    hidden: false,
    pageContext: 'main',
  }
}

function resolveInjectedMenuLabel(
  item: { id: string; label?: string; labelKey?: string },
  t: (key: string, fallback?: string) => string,
): string {
  if (item.labelKey && item.label) return t(item.labelKey, item.label)
  if (item.labelKey) return t(item.labelKey, item.id)
  if (item.label && item.label.includes('.')) return t(item.label, item.id)
  return item.label ?? item.id
}

function shouldBypassLogoOptimization(src?: string | null): boolean {
  const value = src ?? ''
  return (
    /^https?:\/\//.test(value)
    || /^data:image\//.test(value)
    || /^\/api\/attachments\/(?:image|file)\//.test(value)
    || /^\/api\/branding_profiles\/logo\//.test(value)
  )
}

function renderSingleShellLogoImage({
  logo,
  brandName,
  unoptimized,
  compact,
  mobile,
  extraClassName = '',
}: {
  logo?: ShellLogo
  brandName: string
  unoptimized?: boolean
  compact: boolean
  mobile: boolean
  extraClassName?: string
}) {
  const src = logo?.src ?? '/open-mercato.svg'
  const alt = logo?.alt ?? brandName
  const isCustomLogo = Boolean(logo?.src)
  const preserveAspectRatio = Boolean(logo?.preserveAspectRatio)
  const suffix = extraClassName ? ` ${extraClassName}` : ''
  if (!isCustomLogo || !preserveAspectRatio) {
    return (
      <Image
        src={src}
        alt={alt}
        width={mobile ? 28 : 40}
        height={mobile ? 28 : 40}
        className={`${mobile ? 'rounded' : 'rounded-full'} shrink-0 object-cover${suffix}`}
        unoptimized={unoptimized ? true : undefined}
      />
    )
  }

  const width = compact ? 40 : mobile ? 96 : 120
  const height = mobile ? 28 : 40
  const baseClassName = compact
    ? 'h-10 max-w-10 w-auto shrink-0 object-contain'
    : mobile
      ? 'h-7 max-w-24 w-auto shrink-0 object-contain'
      : 'h-10 max-w-[120px] w-auto shrink-0 object-contain'

  return (
    <Image
      src={src}
      alt={alt}
      width={width}
      height={height}
      className={`${baseClassName}${suffix}`}
      unoptimized={unoptimized ? true : undefined}
    />
  )
}

function ShellBrandLogo({
  logo,
  darkLogo,
  brandName,
  unoptimized,
  compact = false,
  mobile = false,
}: {
  logo?: ShellLogo
  darkLogo?: ShellLogo
  brandName: string
  unoptimized?: boolean
  compact?: boolean
  mobile?: boolean
}) {
  if (darkLogo?.src) {
    return (
      <>
        {renderSingleShellLogoImage({
          logo,
          brandName,
          unoptimized,
          compact,
          mobile,
          extraClassName: 'dark:hidden',
        })}
        {renderSingleShellLogoImage({
          logo: darkLogo,
          brandName,
          unoptimized,
          compact,
          mobile,
          extraClassName: 'hidden dark:block',
        })}
      </>
    )
  }
  return renderSingleShellLogoImage({
    logo,
    brandName,
    unoptimized,
    compact,
    mobile,
  })
}

function mergeSidebarItemsWithInjected(
  items: SidebarItem[],
  injectedItems: InjectionMenuItem[],
  t: (key: string, fallback?: string) => string,
): SidebarItem[] {
  if (injectedItems.length === 0) return items

  const builtInById = new Map<string, SidebarItem>()
  for (const item of items) {
    builtInById.set(item.id ?? item.href, item)
  }

  const merged = mergeMenuItems(
    items.map((item) => ({
      id: item.id ?? item.href,
    })),
    injectedItems,
  )

  const result: SidebarItem[] = []
  for (const entry of merged) {
    if (entry.source === 'built-in') {
      const original = builtInById.get(entry.id)
      if (original) result.push(original)
      continue
    }
    const translatedLabel = resolveInjectedMenuLabel(
      { id: entry.id, label: entry.label, labelKey: entry.labelKey },
      t,
    )
    const converted = convertInjectedMenuItemToSidebarItem(
      {
        id: entry.id,
        label: translatedLabel,
        icon: entry.icon,
        href: entry.href,
      },
      translatedLabel,
    )
    if (converted) result.push(converted)
  }

  return result
}

function mergeSidebarGroupsWithInjected(
  groups: SidebarGroup[],
  injectedItems: InjectionMenuItem[],
  t: (key: string, fallback?: string) => string,
): SidebarGroup[] {
  if (injectedItems.length === 0) return groups

  const injectedByGroup = new Map<string, InjectionMenuItem[]>()
  const ungrouped: InjectionMenuItem[] = []

  for (const item of injectedItems) {
    if (item.groupId && item.groupId.trim().length > 0) {
      const groupItems = injectedByGroup.get(item.groupId) ?? []
      groupItems.push(item)
      injectedByGroup.set(item.groupId, groupItems)
      continue
    }
    ungrouped.push(item)
  }

  const nextGroups = groups.map((group, index) => {
    const groupId = group.id || resolveGroupKey(group)
    const groupInjected = [
      ...(injectedByGroup.get(groupId) ?? []),
      ...(index === 0 ? ungrouped : []),
    ]
    return {
      ...group,
      items: mergeSidebarItemsWithInjected(group.items, groupInjected, t),
    }
  })

  const existingIds = new Set(nextGroups.map((group) => group.id || resolveGroupKey(group)))
  for (const [groupId, items] of injectedByGroup.entries()) {
    if (existingIds.has(groupId)) continue
    const first = items[0]
    const label = first.groupLabelKey
      ? t(first.groupLabelKey, first.groupLabel ?? groupId)
      : (first.groupLabel ?? groupId)
    const groupItems = mergeSidebarItemsWithInjected([], items, t)
    if (groupItems.length === 0) continue
    nextGroups.push({
      id: groupId,
      name: label,
      defaultName: label,
      items: groupItems,
    })
  }

  return nextGroups
}

function mergeSectionGroupsWithInjected(
  sections: SectionNavGroup[],
  injectedItems: InjectionMenuItem[],
  t: (key: string, fallback?: string) => string,
): SectionNavGroup[] {
  if (injectedItems.length === 0) return sections
  const byGroup = new Map<string, InjectionMenuItem[]>()
  for (const item of injectedItems) {
    const groupId = item.groupId && item.groupId.trim().length > 0 ? item.groupId : 'injected'
    const bucket = byGroup.get(groupId) ?? []
    bucket.push(item)
    byGroup.set(groupId, bucket)
  }

  const nextSections = sections.map((section) => {
    const sectionItems = byGroup.get(section.id) ?? []
    if (sectionItems.length === 0) return section
    const mergedItems = mergeMenuItems(
      section.items.map((item) => ({ id: item.id, item })),
      sectionItems,
    ).flatMap((item, index) => {
      if (item.source === 'built-in') {
        const original = section.items.find((entry) => entry.id === item.id)
        return original ? [{ ...original, order: index }] : []
      }
      if (!item.href) return []
      const label = resolveInjectedMenuLabel(item, t)
      return [{
        id: item.id,
        label,
        href: item.href,
        icon: resolveInjectedIcon(item.icon) ?? undefined,
        order: index,
      }]
    })
    return {
      ...section,
      items: mergedItems,
    }
  })

  for (const [sectionId, sectionItems] of byGroup.entries()) {
    const exists = nextSections.some((section) => section.id === sectionId)
    if (exists) continue
    const first = sectionItems[0]
    const label = first.groupLabelKey
      ? t(first.groupLabelKey, first.groupLabel ?? sectionId)
      : (first.groupLabel ?? sectionId)
    const items = sectionItems.flatMap((item, index) => {
      if (!item.href) return []
      const itemLabel = resolveInjectedMenuLabel(item, t)
      return [{
        id: item.id,
        label: itemLabel,
        href: item.href,
        icon: resolveInjectedIcon(item.icon) ?? undefined,
        order: index,
      }]
    })
    if (items.length === 0) continue
    nextSections.push({ id: sectionId, label, order: 999, items })
  }

  return nextSections
}

function resolveGroupKey(group: SidebarGroup): string {
  if (group.id && group.id.length) return group.id
  if (group.defaultName && group.defaultName.length) return slugifySidebarId(group.defaultName)
  return slugifySidebarId(group.name)
}

function resolveItemKey(item: { id?: string; href: string }): string {
  const candidate = item.id?.trim()
  if (candidate && candidate.length > 0) return candidate
  return item.href
}

// Horizontal padding lives on each sidebar block rather than on the <aside>, so the scroll
// container never needs a negative-margin bleed to reach the panel edges. The transition keeps the
// compact/expanded padding step in sync with the aside's width animation.
function sidebarBlockPadding(compact: boolean): string {
  return `${compact ? 'px-2' : 'px-3'} transition-[padding] duration-200 ease-out`
}

/**
 * The live count a module published for this nav item, or nothing at all.
 *
 * Zero and absent both render nothing: a "0" chip is noise dressed as
 * information. Collapsed sidebars keep the chip — it is the only thing left
 * saying something needs you.
 */
function NavItemBadge({ href, compact }: { href: string; compact: boolean }) {
  const badge = useNavBadge(href)
  if (!badge || badge.count <= 0) return null
  const display = badge.count > 99 ? '99+' : String(badge.count)
  const tone = badge.tone === 'attention'
    ? 'bg-status-warning-bg text-status-warning-text'
    : 'bg-muted text-muted-foreground'
  return (
    <span
      className={`ml-auto inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-xs font-medium ${tone} ${
        compact ? 'absolute right-0 top-0 -mr-1 -mt-1' : ''
      }`}
      aria-label={badge.label ?? display}
    >
      {display}
    </span>
  )
}

// An InjectionSpot renders nothing when no widget is registered, so its wrapper must collapse
// instead of surviving as an empty flex child that still costs a full `gap-3`.
function sidebarInjectionWrapper(compact: boolean): string {
  return `${sidebarBlockPadding(compact)} empty:hidden`
}

function SerializedIcon({ markup }: { markup: string }) {
  return <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: markup }} />
}

function renderIcon(
  icon: React.ReactNode | undefined,
  iconName: string | undefined,
  iconMarkup: string | undefined,
  fallback: React.ReactNode,
) {
  if (icon) return icon
  if (iconName) {
    const resolved = resolveInjectedIcon(iconName)
    if (resolved) return resolved
  }
  if (iconMarkup) return <SerializedIcon markup={iconMarkup} />
  return fallback
}

export type AppShellContentWidth = 'contained' | 'full'

const HeaderContext = createContext<{
  setBreadcrumb: (b?: Breadcrumb) => void
  setTitle: (t?: string) => void
  setContentWidth?: (width: AppShellContentWidth) => void
} | null>(null)

/**
 * Additive contract that lets a page under the backend shell drive the desktop
 * sidebar collapse without owning the shell. `requestCollapse(true)` forces the
 * sidebar to render collapsed without overwriting the user's persisted manual
 * preference; `releaseRequest()` drops the request and falls back to whatever
 * the underlying state is (including any active settings/profile force-collapse).
 */
export type SidebarCollapseContextValue = {
  collapsed: boolean
  setCollapsed: (next: boolean) => void
  requestCollapse: (next: boolean) => void
  releaseRequest: () => void
}

const noopSidebarCollapse: SidebarCollapseContextValue = {
  collapsed: false,
  setCollapsed: () => {},
  requestCollapse: () => {},
  releaseRequest: () => {},
}

const SidebarCollapseContext = createContext<SidebarCollapseContextValue | null>(null)

/**
 * Read the backend shell's sidebar-collapse controls. Returns a safe no-op
 * default when called outside `AppShell` so standalone renders and tests never
 * crash.
 */
export function useSidebarCollapse(): SidebarCollapseContextValue {
  return useContext(SidebarCollapseContext) ?? noopSidebarCollapse
}

export function ApplyBreadcrumb({ breadcrumb, title, titleKey }: { breadcrumb?: Array<{ label: string; href?: string; labelKey?: string }>; title?: string; titleKey?: string }) {
  const ctx = useContext(HeaderContext)
  const t = useT()
  const resolvedBreadcrumb = React.useMemo<Breadcrumb | undefined>(() => {
    if (!breadcrumb) return undefined
    return breadcrumb.map(({ label, labelKey, href }) => {
      const translated = labelKey ? t(labelKey) : undefined
      const finalLabel = translated && translated !== labelKey ? translated : label
      return {
        href,
        label: finalLabel,
      }
    })
  }, [breadcrumb, t])
  const resolvedTitle = React.useMemo(() => {
    if (!titleKey) return title
    const translated = t(titleKey)
    if (translated && translated !== titleKey) return translated
    return title
  }, [titleKey, title, t])
  React.useEffect(() => {
    ctx?.setBreadcrumb(resolvedBreadcrumb)
    if (resolvedTitle !== undefined) ctx?.setTitle(resolvedTitle)
  }, [ctx, resolvedBreadcrumb, resolvedTitle])
  return null
}

export function ApplyContentWidth({ width }: { width: AppShellContentWidth }) {
  const ctx = useContext(HeaderContext)
  const setContentWidth = ctx?.setContentWidth
  React.useEffect(() => {
    if (!setContentWidth) return
    setContentWidth(width)
    return () => setContentWidth('contained')
  }, [setContentWidth, width])
  return null
}

const DefaultIcon = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
    <path d="M8 6h13M8 12h13M8 18h13"/>
    <path d="M3 6h.01M3 12h.01M3 18h.01"/>
  </svg>
)

// DataTable icon used for dynamic custom entity records links
const DataTableIcon = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
    <rect x="3" y="4" width="18" height="16" rx="2" ry="2"/>
    <line x1="3" y1="8" x2="21" y2="8"/>
    <line x1="9" y1="8" x2="9" y2="20"/>
    <line x1="15" y1="8" x2="15" y2="20"/>
  </svg>
)

const CustomizeIcon = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.05.05a2 2 0 1 1-2.83 2.83l-.05-.05A1.65 1.65 0 0 0 15 19.4a1.65 1.65 0 0 0-1 .6 1.65 1.65 0 0 0-.33 1.82l-.05.05a2 2 0 1 1-2.83-2.83l.05-.05A1.65 1.65 0 0 0 9 15a1.65 1.65 0 0 0-1-.6 1.65 1.65 0 0 0-1.82.33l-.05.05a2 2 0 1 1-2.83-2.83l.05-.05A1.65 1.65 0 0 0 4.6 9 1.65 1.65 0 0 0 4 8a1.65 1.65 0 0 0-.6-1.82l-.05-.05a2 2 0 1 1 2.83-2.83l.05.05A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-.6 1.65 1.65 0 0 0 .33-1.82l.05-.05a2 2 0 1 1 2.83 2.83l-.05.05A1.65 1.65 0 0 0 15 9a1.65 1.65 0 0 0 1 .6 1.65 1.65 0 0 0 1.82-.33l.05-.05a2 2 0 1 1 2.83 2.83l-.05.05A1.65 1.65 0 0 0 19.4 15z" />
  </svg>
)

const BackArrowIcon = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M19 12H5M12 19l-7-7 7-7" />
  </svg>
)

function Chevron({ open }: { open: boolean }) {
  return (
    <svg className={`transition-transform ${open ? 'rotate-180' : ''}`} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M6 9l6 6 6-6"/></svg>
  )
}

export function AppShell(props: AppShellProps) {
  return (
    <QueryProvider>
      <BackendChromeProvider adminNavApi={props.adminNavApi}>
        <AiChatSessionsProvider>
          <AiDockProvider>
            <AppShellBody {...props} />
          </AiDockProvider>
        </AiChatSessionsProvider>
      </BackendChromeProvider>
    </QueryProvider>
  )
}

function AppShellBody({ productName, logo, initialBrand, email, groups, rightHeaderSlot, children, sidebarCollapsedDefault = false, currentTitle, breadcrumb, version, settingsSectionTitle, settingsPathPrefixes = [], settingsSections, profileSections, profileSectionTitle, profilePathPrefixes = [], mobileSidebarSlot, hideFooter = false, embedded = false, progressCompletedAutoHideMs }: AppShellProps) {
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const t = useT()
  const locale = useLocale()
  const { payload: chromePayload, isReady: isChromeReady, isLoading: isChromeLoading } = useBackendChrome()
  const resolvedGroups = React.useMemo(
    () => cloneSidebarGroups(chromePayload?.groups ?? groups),
    [chromePayload?.groups, groups],
  )
  const resolvedSettingsSections = chromePayload?.settingsSections ?? settingsSections
  const resolvedSettingsPathPrefixes = chromePayload?.settingsPathPrefixes ?? settingsPathPrefixes
  const resolvedProfileSections = chromePayload?.profileSections ?? profileSections
  const resolvedProfilePathPrefixes = chromePayload?.profilePathPrefixes ?? profilePathPrefixes
  const { items: mainSidebarInjectedMenuItems } = useInjectedMenuItems('menu:sidebar:main')
  const { items: settingsSidebarInjectedMenuItems } = useInjectedMenuItems('menu:sidebar:settings')
  const { items: profileSidebarInjectedMenuItems } = useInjectedMenuItems('menu:sidebar:profile')
  const { items: topbarInjectedMenuItems } = useInjectedMenuItems('menu:topbar:actions')
  useEventBridge() // SSE DOM Event Bridge — singleton SSE connection for real-time server events
  const resolvedProductName = productName ?? t('appShell.productName')
  const brandStyle = useBrandStyle()
  const hasAuthoritativeSsrBrand = initialBrand !== undefined
  const navTenantBrand = React.useMemo(
    () => (hasAuthoritativeSsrBrand ? null : projectTenantBrandingToChromeBrand(chromePayload?.tenantBranding)),
    [hasAuthoritativeSsrBrand, chromePayload?.tenantBranding],
  )
  const tenantIdentity = hasAuthoritativeSsrBrand ? initialBrand : navTenantBrand
  const usingTenantLogo = !brandStyle?.logo && Boolean(tenantIdentity?.logo?.src)
  const tenantLogoName = tenantIdentity?.name || resolvedProductName
  const tenantLogoAlt = t('appShell.brandLogoAlt', tenantLogoName, { productName: tenantLogoName })
  const resolvedLogo: ShellLogo | undefined = brandStyle?.logo
    ? { src: brandStyle.logo, preserveAspectRatio: true }
    : tenantIdentity?.logo?.src
      ? {
          ...tenantIdentity.logo,
          alt: tenantIdentity.logo.alt ?? tenantLogoAlt,
          preserveAspectRatio: tenantIdentity.logo.preserveAspectRatio ?? true,
        }
      : chromePayload?.brand?.logo?.src
        ? chromePayload.brand.logo
        : logo
  const resolvedDarkLogo: ShellLogo | undefined = brandStyle?.logo
    ? undefined
    : tenantIdentity?.logo?.src && tenantIdentity.darkLogo?.src
      ? {
          ...tenantIdentity.darkLogo,
          alt: tenantIdentity.darkLogo.alt ?? tenantLogoAlt,
          preserveAspectRatio: tenantIdentity.darkLogo.preserveAspectRatio ?? true,
        }
      : !tenantIdentity?.logo?.src && chromePayload?.brand?.logo?.src && chromePayload.brand.darkLogo?.src
        ? chromePayload.brand.darkLogo
        : undefined
  const resolvedBrandName = tenantIdentity?.name
    ? tenantIdentity.name
    : chromePayload?.brand?.logo?.src
      ? chromePayload.brand.name ?? resolvedProductName
      : resolvedProductName
  const resolvedLogoBypassesOptimization =
    usingTenantLogo
    || shouldBypassLogoOptimization(resolvedLogo?.src)
    || shouldBypassLogoOptimization(resolvedDarkLogo?.src)
  const [mobileOpen, setMobileOpen] = React.useState(false)
  // When the mobile drawer opens on a settings/profile route, it follows the
  // section sidebar by default. Set to 'main' to force-show the main nav even
  // when the route is in a section context. Reset on close.
  const [mobileDrawerView, setMobileDrawerView] = React.useState<'auto' | 'main'>('auto')
  // Clear the persistent record-conflict bar when the route changes. The
  // conflict is scoped to the record the user was editing, so navigating to an
  // unrelated page should dismiss it instead of carrying a stale "Record
  // changed" bar across modules.
  React.useEffect(() => {
    dismissRecordConflict()
  }, [pathname])
  React.useEffect(() => {
    if (!mobileOpen) setMobileDrawerView('auto')
  }, [mobileOpen])
  // Initialize from server-provided prop only to avoid hydration flicker
  const [collapsed, setCollapsed] = React.useState(sidebarCollapsedDefault)
  // External collapse request (additive). A page under the shell can force the
  // sidebar collapsed via `useSidebarCollapse().requestCollapse(true)` without
  // touching `collapsed` (the user's persisted manual preference) — so nothing
  // is written to localStorage/cookie and `releaseRequest()` restores the prior
  // underlying state. Default `null` means "no request", keeping behavior
  // byte-for-byte identical when no page consumes the context.
  const [externalCollapseRequest, setExternalCollapseRequest] = React.useState<boolean | null>(null)
  // Remember the value the user manually had before an external request took
  // over, mirroring `collapsedBeforeSectionRef`. Not required for correctness
  // (the request never mutates `collapsed`) but keeps the intent explicit.
  const collapsedBeforeExternalRequestRef = React.useRef<boolean | null>(null)
  // Maintain internal nav state so we can augment it client-side
  const [navGroups, setNavGroups] = React.useState(resolvedGroups)
  const [openGroups, setOpenGroups] = React.useState<Record<string, boolean>>(() =>
    Object.fromEntries(resolvedGroups.map((g) => [resolveGroupKey(g), true])) as Record<string, boolean>
  )
  const [openGroupsLoaded, setOpenGroupsLoaded] = React.useState(false)
  const [headerTitle, setHeaderTitle] = React.useState<string | undefined>(currentTitle)
  const [headerBreadcrumb, setHeaderBreadcrumb] = React.useState<Breadcrumb | undefined>(breadcrumb)
  const [contentWidth, setContentWidth] = React.useState<AppShellContentWidth>('contained')
  const [navQuery, setNavQuery] = React.useState('')
  const navQueryNorm = navQuery.trim().toLowerCase()
  const navQueryActive = navQueryNorm.length > 0
  const matchesQuery = React.useCallback((label: string | undefined) => {
    if (!navQueryActive) return true
    if (!label) return false
    return label.toLowerCase().includes(navQueryNorm)
  }, [navQueryActive, navQueryNorm])
  // An active external collapse request wins over the manual/section state
  // ("collapsed wins"); when released (`null`) we fall back to `collapsed`,
  // which already reflects any settings/profile force-collapse.
  const effectiveCollapsed = externalCollapseRequest === true ? true : collapsed
  const expandedSidebarWidth = '240px'

  const requestCollapse = React.useCallback((next: boolean) => {
    setExternalCollapseRequest((prev) => {
      if (prev === null) collapsedBeforeExternalRequestRef.current = collapsed
      return next
    })
  }, [collapsed])
  const releaseRequest = React.useCallback(() => {
    collapsedBeforeExternalRequestRef.current = null
    setExternalCollapseRequest(null)
  }, [])
  const sidebarCollapseValue = React.useMemo<SidebarCollapseContextValue>(() => ({
    collapsed: effectiveCollapsed,
    setCollapsed: (next: boolean) => setCollapsed(next),
    requestCollapse,
    releaseRequest,
  }), [effectiveCollapsed, requestCollapse, releaseRequest])

  // Track scroll position of the desktop sidebar's inner scroll container so we can
  // flip the affordance chevron between down/up (and hide it entirely when content
  // fits without scrolling). The inner div is rendered deep in renderSidebar /
  // renderSectionSidebar — we tag it with `data-sidebar-scroll="true"` and look it
  // up via the aside ref so we don't have to thread refs through the JSX tree.
  const sidebarAsideRef = React.useRef<HTMLElement>(null)
  const [sidebarScrollState, setSidebarScrollState] = React.useState<'down' | 'up' | 'none'>('down')
  const sidebarScrollIntentRef = React.useRef<'top' | 'bottom' | null>(null)

  // Click-to-scroll handler for the sidebar affordance chevron (#1803). Resolves the
  // scroll target lazily through the aside ref so we don't have to thread refs into
  // renderSidebar; respects `prefers-reduced-motion` by falling back to instant
  // scrolling when the user has opted out of smooth motion.
  const handleSidebarChevronScroll = React.useCallback((target: 'top' | 'bottom') => {
    const aside = sidebarAsideRef.current
    if (!aside) return
    const scrollTarget = aside.querySelector<HTMLElement>('[data-sidebar-scroll="true"]')
    if (!scrollTarget) return
    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const behavior: ScrollBehavior = prefersReducedMotion ? 'auto' : 'smooth'
    const maxScrollTop = Math.max(0, scrollTarget.scrollHeight - scrollTarget.clientHeight)
    if (maxScrollTop <= 1) {
      sidebarScrollIntentRef.current = null
      setSidebarScrollState('none')
      return
    }
    sidebarScrollIntentRef.current = target
    setSidebarScrollState(target === 'bottom' ? 'up' : 'down')
    scrollTarget.scrollTo({
      top: target === 'top' ? 0 : maxScrollTop,
      behavior,
    })
  }, [])
  React.useEffect(() => {
    const aside = sidebarAsideRef.current
    if (!aside) return
    const target = aside.querySelector<HTMLElement>('[data-sidebar-scroll="true"]')
    if (!target) return
    const update = () => {
      const { scrollTop, scrollHeight, clientHeight } = target
      const canScroll = scrollHeight > clientHeight + 1
      if (!canScroll) {
        sidebarScrollIntentRef.current = null
        setSidebarScrollState('none')
        return
      }
      const maxScrollTop = Math.max(0, scrollHeight - clientHeight)
      const atTop = scrollTop <= 8
      const atBottom = scrollTop >= maxScrollTop - 8
      const scrollIntent = sidebarScrollIntentRef.current
      if (scrollIntent === 'bottom') {
        if (atBottom) sidebarScrollIntentRef.current = null
        setSidebarScrollState('up')
        return
      }
      if (scrollIntent === 'top') {
        if (atTop) sidebarScrollIntentRef.current = null
        setSidebarScrollState('down')
        return
      }
      setSidebarScrollState(atBottom ? 'up' : 'down')
    }
    update()
    target.addEventListener('scroll', update, { passive: true })
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null
    ro?.observe(target)
    return () => {
      target.removeEventListener('scroll', update)
      ro?.disconnect()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname, effectiveCollapsed])
  const injectionContext = React.useMemo(
    () => ({
      path: pathname ?? '',
      query: searchParams?.toString() ?? '',
    }),
    [pathname, searchParams],
  )

  // AppShell-owned transport for the current detail record (Phase 0 / S2).
  // Detail pages publish here; the merged context feeds the global
  // `backend:record:current` mount so the record_locks widget can resolve the
  // resource without a hardcoded path allowlist. Stale context (published for a
  // different path) is ignored so it never leaks across route transitions.
  const [currentRecordInjectionContext, setCurrentRecordInjectionContext] =
    React.useState<RecordInjectionContext | null>(null)

  const recordInjectionContext = React.useMemo(() => {
    if (!currentRecordInjectionContext) return injectionContext
    const publishedPath = currentRecordInjectionContext.path
    if (publishedPath && pathname && publishedPath !== pathname) return injectionContext
    return { ...injectionContext, ...currentRecordInjectionContext }
  }, [injectionContext, currentRecordInjectionContext, pathname])

  const isOnSettingsPath = React.useMemo(() => {
    if (!pathname) return false
    if (pathname === '/backend/settings') return true
    if (resolvedSettingsPathPrefixes.some((prefix) => pathname.startsWith(prefix))) return true
    return settingsSidebarInjectedMenuItems.some(
      (item) => typeof item.href === 'string' && item.href.length > 0 && (pathname === item.href || pathname.startsWith(`${item.href}/`)),
    )
  }, [pathname, resolvedSettingsPathPrefixes, settingsSidebarInjectedMenuItems])

  const isOnProfilePath = React.useMemo(() => {
    if (!pathname) return false
    if (pathname === '/backend/profile') return true
    return resolvedProfilePathPrefixes.some((prefix) => pathname.startsWith(prefix))
  }, [pathname, resolvedProfilePathPrefixes])

  const sidebarMode: 'main' | 'settings' | 'profile' =
    isOnSettingsPath ? 'settings' :
    isOnProfilePath ? 'profile' :
    'main'

  const mainNavGroupsWithInjected = React.useMemo(
    () => mergeSidebarGroupsWithInjected(navGroups, mainSidebarInjectedMenuItems, t),
    [mainSidebarInjectedMenuItems, navGroups, t],
  )

  // Lock body scroll when mobile drawer is open so touch scroll stays in the drawer
  React.useEffect(() => {
    if (!mobileOpen || typeof document === 'undefined') return
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prev
    }
  }, [mobileOpen])

  React.useEffect(() => {
    if (!isChromeReady && resolvedGroups.length === 0) return
    const parsed = readVersionedPreference<Record<string, boolean>>(
      SIDEBAR_OPEN_GROUPS_KEY,
      SIDEBAR_OPEN_GROUPS_VERSION,
      isBooleanRecord,
      {},
      { legacyIsValid: isBooleanRecord },
    )
    setOpenGroupsLoaded(true)
    if (Object.keys(parsed).length === 0) return
    setOpenGroups((prev) => {
      const next = { ...prev }
      for (const group of resolvedGroups) {
        const key = resolveGroupKey(group)
        if (key in parsed) next[key] = !!parsed[key]
        else if (group.name in parsed) next[key] = !!parsed[group.name]
      }
      return next
    })
  }, [isChromeReady, resolvedGroups])

  const toggleGroup = (groupId: string) => setOpenGroups((prev) => ({ ...prev, [groupId]: prev[groupId] === false }))

  const asideWidth = effectiveCollapsed ? '80px' : expandedSidebarWidth
  // Use min-h-svh so the border extends with tall content; no overflow so sticky bottom works
  const asideClassesBase = `border-r bg-sidebar py-4`;

  // Persist collapse state to localStorage and cookie. Both writes can throw in
  // private/incognito mode (storage blocked) or when cookies are disabled —
  // the persisted preference is purely a UX nice-to-have, never functional, so
  // swallow the failure and let the component fall back to the default state.
  // This is a trivial scalar flag ('1' | '0') with no schema to evolve, so it is
  // intentionally kept raw rather than wrapped in a versioned envelope (the
  // versioning threshold lives in `@open-mercato/shared/lib/browser/versionedPreference`).
  React.useEffect(() => {
    try { localStorage.setItem('om:sidebarCollapsed', collapsed ? '1' : '0') } catch { /* localStorage blocked (private mode) — non-critical */ }
    try {
      document.cookie = `om_sidebar_collapsed=${collapsed ? '1' : '0'}; path=/; max-age=31536000; samesite=lax`
    } catch { /* cookies disabled — non-critical */ }
  }, [collapsed])

  // Two-level sidebar (Option B): when entering settings/profile mode, force the
  // main sidebar to collapsed (icons only) so the section sub-nav can sit beside
  // it; restore the user's previous expansion when returning to the main mode.
  // Initial ref is 'main' so direct mounts on /backend/settings also auto-collapse.
  const collapsedBeforeSectionRef = React.useRef<boolean | null>(null)
  const previousSidebarModeRef = React.useRef<'main' | 'settings' | 'profile'>('main')
  React.useEffect(() => {
    const previous = previousSidebarModeRef.current
    if (previous === 'main' && sidebarMode !== 'main') {
      collapsedBeforeSectionRef.current = collapsed
      if (!collapsed) setCollapsed(true)
    } else if (previous !== 'main' && sidebarMode === 'main' && collapsedBeforeSectionRef.current !== null) {
      const restoreTo = collapsedBeforeSectionRef.current
      collapsedBeforeSectionRef.current = null
      if (collapsed !== restoreTo) setCollapsed(restoreTo)
    }
    previousSidebarModeRef.current = sidebarMode
  }, [sidebarMode, collapsed])
  React.useEffect(() => {
    if (!openGroupsLoaded) return
    writeVersionedPreference(SIDEBAR_OPEN_GROUPS_KEY, SIDEBAR_OPEN_GROUPS_VERSION, openGroups)
  }, [openGroups, openGroupsLoaded])

  // Ensure current route's group is expanded on load
  React.useEffect(() => {
    const activeGroup = navGroups.find((g) => g.items.some((i) => pathname?.startsWith(i.href)))
    if (!activeGroup) return
    const key = resolveGroupKey(activeGroup)
    setOpenGroups((prev) => (prev[key] === false ? { ...prev, [key]: true } : prev))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname, navGroups])
  // Reset stale header state before applying server props and before the new
  // page's passive ApplyBreadcrumb effect. The ordering matters for layouts
  // that persist across client-side navigation.
  const prevPathname = React.useRef(pathname)
  useIsomorphicLayoutEffect(() => {
    if (pathname !== prevPathname.current) {
      prevPathname.current = pathname
      setHeaderTitle(undefined)
      setHeaderBreadcrumb(undefined)
    }
  }, [pathname])
  // Keep header state in sync with props (server-side updates). A child page's
  // ApplyBreadcrumb effect runs afterward and may refine this static trail.
  useIsomorphicLayoutEffect(() => {
    setHeaderTitle(currentTitle)
    setHeaderBreadcrumb(breadcrumb)
  }, [currentTitle, breadcrumb])

  // Keep navGroups in sync when server-provided groups change
  React.useEffect(() => {
    setNavGroups(cloneSidebarGroups(resolvedGroups))
  }, [resolvedGroups])

  function renderSectionSidebar(
    sections: SectionNavGroup[],
    title: string,
    compact: boolean,
    hideHeader?: boolean,
    hideSearch?: boolean
  ) {
    const sortedSections = [...sections].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    const lastVisibleIndex = sortedSections.length - 1
    const blockPadding = sidebarBlockPadding(compact)

    return (
      <div className="flex h-full flex-col gap-3">
        {!hideHeader && (
          <div className={`mb-2 ${blockPadding}`}>
            <Link
              href="/backend"
              className={`flex items-center gap-3 rounded-xl transition-colors hover:bg-sidebar-accent/70 ${compact ? 'p-2 justify-center' : 'p-3'}`}
              aria-label={t('appShell.goToDashboard')}
            >
              <ShellBrandLogo logo={resolvedLogo} darkLogo={resolvedDarkLogo} brandName={resolvedBrandName} compact={compact} unoptimized={resolvedLogoBypassesOptimization} />
              {!compact && <span className="truncate text-sm font-medium text-foreground">{resolvedBrandName}</span>}
            </Link>
          </div>
        )}
        {!compact && !hideSearch && (
          <div className={blockPadding}>
            <SearchInput
              value={navQuery}
              onChange={setNavQuery}
              placeholder={t('appShell.searchNavPlaceholder', 'Search...')}
              aria-label={t('appShell.searchNavAria', 'Search navigation')}
              clearLabel={t('appShell.searchNavClear', 'Clear search')}
              className="mb-2"
            />
          </div>
        )}
        <div data-sidebar-scroll="true" className="flex flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto scrollbar-hide">
          <nav className="flex flex-col gap-2">
          {sortedSections.map((section, sectionIndex) => {
            const sectionNavQueryActive = hideSearch ? false : navQueryActive
            const sectionLabel = section.labelKey ? t(section.labelKey, section.label) : section.label
            const sectionMatches = sectionNavQueryActive && matchesQuery(sectionLabel)
            const matchesItemQuery = (item: typeof section.items[number]): boolean => {
              if (!sectionNavQueryActive) return true
              const label = item.labelKey ? t(item.labelKey, item.label) : item.label
              if (matchesQuery(label)) return true
              return Array.isArray(item.children) && item.children.some(matchesItemQuery)
            }
            const visibleItems = sectionNavQueryActive && !sectionMatches
              ? section.items.filter(matchesItemQuery)
              : section.items
            if (visibleItems.length === 0) return null
            const sortedItems = [...visibleItems].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
            const sectionKey = `settings:${section.id}`
            const open = sectionNavQueryActive ? true : openGroups[sectionKey] !== false
            const sortSectionItems = (items: typeof section.items = []) =>
              [...items].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
            const filterChildren = (children: typeof section.items | undefined) => {
              if (!children) return [] as typeof section.items
              if (!sectionNavQueryActive) return [...children]
              return children.filter(matchesItemQuery)
            }

            const renderSectionItem = (item: (typeof section.items)[number], depth = 0): React.ReactNode => {
              const label = item.labelKey ? t(item.labelKey, item.label) : item.label
              const childItems = sortSectionItems(filterChildren(item.children))
              const hasMoreSpecificSibling =
                depth === 0 &&
                !!pathname &&
                sortedItems.some(
                  (sibling) =>
                    sibling.id !== item.id &&
                    sibling.href.length > item.href.length &&
                    (pathname === sibling.href || pathname.startsWith(`${sibling.href}/`)),
                )
              const isOnItemBranch =
                !!pathname &&
                !hasMoreSpecificSibling &&
                (pathname === item.href || pathname.startsWith(`${item.href}/`))
              const hasActiveChild = !!(pathname && childItems.some((child) => (
                pathname === child.href ||
                pathname.startsWith(`${child.href}/`)
              )))
              const showChildren = childItems.length > 0 && (isOnItemBranch || sectionNavQueryActive)
              const isActive = isOnItemBranch || hasActiveChild
              const base = compact ? 'w-10 h-10 justify-center' : 'w-full py-2 gap-2'
              const spacingStyle = !compact
                ? {
                    paddingLeft: `${12 + depth * 16}px`,
                    paddingRight: '12px',
                  }
                : undefined

              return (
                <React.Fragment key={item.id}>
                  <Link
                    href={item.href}
                    className={`relative text-sm font-medium rounded-lg inline-flex items-center ${base} ${
                      isActive
                        ? 'bg-sidebar-accent text-sidebar-accent-foreground shadow-xs'
                        : 'text-muted-foreground hover:bg-sidebar-accent/70'
                    }`}
                    style={spacingStyle}
                    title={compact ? label : undefined}
                    data-menu-item-id={item.id}
                    onClick={() => setMobileOpen(false)}
                  >
                    {isActive && (
                      <span aria-hidden className={`absolute ${compact ? 'left-[-20px]' : 'left-[-12px]'} top-2 w-1 h-5 rounded-r bg-foreground`} />
                    )}
                    <span className="flex items-center justify-center shrink-0">
                      {renderIcon(
                        item.icon,
                        item.iconName,
                        item.iconMarkup,
                        item.href.includes('/backend/entities/user/') && item.href.endsWith('/records') ? DataTableIcon : DefaultIcon,
                      )}
                    </span>
                    {!compact && <span className="truncate">{label}</span>}
                    <NavItemBadge href={item.href} compact={compact} />
                  </Link>
                  {showChildren ? childItems.map((child) => renderSectionItem(child, depth + 1)) : null}
                </React.Fragment>
              )
            }

            return (
              <div
                key={section.id}
                className={`${blockPadding} ${sectionIndex !== lastVisibleIndex ? 'border-b pb-2' : ''}`}
                data-sidebar-group="true"
              >
                {!compact && (
                  <Button
                    variant="muted"
                    onClick={() => toggleGroup(sectionKey)}
                    className="w-full px-1 justify-between flex text-xs font-medium uppercase tracking-wider text-muted-foreground py-1"
                    aria-expanded={open}
                  >
                    <span>{sectionLabel}</span>
                    <Chevron open={open} />
                  </Button>
                )}
                {(open || compact) && (
                  <div className={`flex flex-col ${compact ? 'items-center' : ''} gap-1`}>
                    {sortedItems.map((item) => renderSectionItem(item))}
                  </div>
                )}
              </div>
            )
          })}
        </nav>
        </div>
      </div>
    )
  }

  function renderSidebar(compact: boolean, hideHeader?: boolean, forceMainOnly?: boolean) {
    const blockPadding = sidebarBlockPadding(compact)
    const injectionWrapper = sidebarInjectionWrapper(compact)

    if (!isChromeReady && isChromeLoading) {
      return (
        <div className={`flex min-h-full flex-col gap-3 ${blockPadding}`} data-testid="backend-chrome-loading">
          {!hideHeader ? (
            <div className="mb-2">
              <Link
                href="/backend"
                className={`flex items-center gap-3 rounded-xl transition-colors hover:bg-sidebar-accent/70 ${compact ? 'p-2 justify-center' : 'p-3'}`}
                aria-label={t('appShell.goToDashboard')}
              >
                <ShellBrandLogo logo={resolvedLogo} darkLogo={resolvedDarkLogo} brandName={resolvedBrandName} compact={compact} unoptimized={resolvedLogoBypassesOptimization} />
                {!compact && <span className="truncate text-sm font-medium text-foreground">{resolvedBrandName}</span>}
              </Link>
            </div>
          ) : null}
          <div className="flex flex-1 flex-col gap-3">
            <div className="space-y-3">
              <div className="h-8 rounded bg-muted/50" />
              <div className="space-y-2 pl-1">
                <div className="h-8 rounded bg-muted/50" />
                <div className="h-8 rounded bg-muted/50" />
                <div className="h-8 rounded bg-muted/50" />
              </div>
            </div>
            <div className="space-y-3">
              <div className="h-8 rounded bg-muted/50" />
              <div className="space-y-2 pl-1">
                <div className="h-8 rounded bg-muted/50" />
                <div className="h-8 rounded bg-muted/50" />
              </div>
            </div>
          </div>
        </div>
      )
    }

    if (!forceMainOnly && sidebarMode === 'settings') {
      const mergedSettingsSections = mergeSectionGroupsWithInjected(
        resolvedSettingsSections ?? [],
        settingsSidebarInjectedMenuItems,
        t,
      )
      if (mergedSettingsSections.length > 0) {
        return renderSectionSidebar(
          mergedSettingsSections,
          settingsSectionTitle ?? t('backend.nav.settings', 'Settings'),
          compact,
          hideHeader
        )
      }
    }

    if (!forceMainOnly && sidebarMode === 'profile' && resolvedProfileSections && resolvedProfileSections.length > 0) {
      const mergedProfileSections = mergeSectionGroupsWithInjected(
        resolvedProfileSections,
        profileSidebarInjectedMenuItems,
        t,
      )
      return renderSectionSidebar(
        mergedProfileSections,
        profileSectionTitle ?? t('backend.nav.profile', 'Profile'),
        compact,
        hideHeader
      )
    }

    const isMobileVariant = !!hideHeader
    const shouldRenderSidebarInjectionSpots = !isMobileVariant

    return (
      <div className="flex h-full flex-col gap-3">
        {!hideHeader && (
          <div className={`mb-2 ${blockPadding}`}>
            <Link
              href="/backend"
              className={`flex items-center gap-3 rounded-xl transition-colors hover:bg-sidebar-accent/70 ${compact ? 'p-2 justify-center' : 'p-3'}`}
              aria-label={t('appShell.goToDashboard')}
            >
              <ShellBrandLogo logo={resolvedLogo} darkLogo={resolvedDarkLogo} brandName={resolvedBrandName} compact={compact} unoptimized={resolvedLogoBypassesOptimization} />
              {!compact && <span className="truncate text-sm font-medium text-foreground">{resolvedBrandName}</span>}
            </Link>
          </div>
        )}
        {shouldRenderSidebarInjectionSpots ? (
          <div className={injectionWrapper} data-sidebar-injection-wrapper="true">
            <InjectionSpot
              spotId={BACKEND_SIDEBAR_TOP_INJECTION_SPOT_ID}
              context={injectionContext}
            />
          </div>
        ) : null}
        {!compact && (
          <div className={blockPadding}>
            <SearchInput
              value={navQuery}
              onChange={setNavQuery}
              placeholder={t('appShell.searchNavPlaceholder', 'Search...')}
              aria-label={t('appShell.searchNavAria', 'Search navigation')}
              clearLabel={t('appShell.searchNavClear', 'Clear search')}
              className="mb-2"
            />
          </div>
        )}
        <div data-sidebar-scroll="true" className="flex flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto scrollbar-hide">
          {(() => {
              const isSettingsPath = (href: string) => {
                if (href === '/backend/settings') return true
                return resolvedSettingsPathPrefixes.some((prefix) => href.startsWith(prefix))
              }

              const isMainItem = (item: SidebarItem) => {
                if (item.pageContext && item.pageContext !== 'main') return false
                if (isSettingsPath(item.href)) return false
                return true
              }

              const mainGroups = mainNavGroupsWithInjected.map((g) => ({
                ...g,
                items: g.items.filter((item) => isMainItem(item) && item.hidden !== true),
              })).filter((g) => g.items.length > 0)

              const mainLastVisibleGroupIndex = (() => {
                for (let idx = mainGroups.length - 1; idx >= 0; idx -= 1) {
                  if (mainGroups[idx].items.some((item) => item.hidden !== true)) return idx
                }
                return -1
              })()

              return (
                <>
                  <nav className="flex flex-col gap-2" data-testid="sidebar">
                    {shouldRenderSidebarInjectionSpots ? (
                      <div className={injectionWrapper} data-sidebar-injection-wrapper="true">
                        <InjectionSpot
                          spotId={BACKEND_SIDEBAR_NAV_INJECTION_SPOT_ID}
                          context={injectionContext}
                        />
                      </div>
                    ) : null}
                    {mainGroups.map((g, gi) => {
                      const groupId = resolveGroupKey(g)
                      const groupMatches = navQueryActive && matchesQuery(g.name)
                      const open = navQueryActive ? true : openGroups[groupId] !== false
                      const visibleItems = g.items.filter((item) => {
                        if (item.hidden === true) return false
                        if (!navQueryActive || groupMatches) return true
                        if (matchesQuery(item.title)) return true
                        const itemChildren = (item.children ?? []).filter((c) => c.hidden !== true)
                        return itemChildren.some((c) => matchesQuery(c.title))
                      })
                      if (visibleItems.length === 0) return null
                      return (
                        <div
                          className={`${blockPadding} ${gi !== mainLastVisibleGroupIndex ? 'border-b pb-2' : ''}`}
                          key={groupId}
                          data-sidebar-group="true"
                        >
                          {!compact && (
                            <Button
                              variant="muted"
                              onClick={() => toggleGroup(groupId)}
                              className="w-full px-1 justify-between flex text-xs font-medium uppercase tracking-wider text-muted-foreground py-1"
                              aria-expanded={open}
                            >
                              <span>{g.name}</span>
                              <Chevron open={open} />
                            </Button>
                          )}
                          {(open || compact) && (
                            <div className={`flex flex-col ${compact ? 'items-center' : ''} gap-1`}>
                              {visibleItems.map((i) => {
                                const allChildItems = (i.children ?? []).filter((child) => child.hidden !== true)
                                const matchingChildItems = navQueryActive
                                  ? allChildItems.filter((c) => matchesQuery(c.title))
                                  : allChildItems
                                const childItems = navQueryActive ? matchingChildItems : allChildItems
                                const showChildren = navQueryActive
                                  ? matchingChildItems.length > 0
                                  : (!!pathname && allChildItems.length > 0 && pathname.startsWith(i.href))
                                const hasActiveChild = !!(pathname && allChildItems.some((c) => pathname.startsWith(c.href)))
                                const isParentActive = (pathname === i.href) || (!navQueryActive && showChildren && !hasActiveChild)
                                const base = compact ? 'w-10 h-10 justify-center' : 'w-full px-3 py-2 gap-2'
                                return (
                                  <React.Fragment key={i.href}>
                                    <Link
                                      href={i.href}
                                      className={`relative text-sm font-medium rounded-lg inline-flex items-center ${base} ${
                                        isParentActive ? 'bg-sidebar-accent text-sidebar-accent-foreground shadow-xs' : 'text-muted-foreground hover:bg-sidebar-accent/70'
                                      } ${i.enabled === false ? 'pointer-events-none opacity-50' : ''}`}
                                      aria-disabled={i.enabled === false}
                                      title={compact ? i.title : undefined}
                                      data-menu-item-id={i.id ?? i.href}
                                      onClick={() => setMobileOpen(false)}
                                    >
                                      {isParentActive ? (
                                        <span aria-hidden className={`absolute ${compact ? 'left-[-20px]' : 'left-[-12px]'} top-2 w-1 h-5 rounded-r bg-foreground`} />
                                      ) : null}
                                      <span className="flex items-center justify-center shrink-0">
                                        {renderIcon(
                                          i.icon,
                                          i.iconName,
                                          i.iconMarkup,
                                          DefaultIcon,
                                        )}
                                      </span>
                                      {!compact && <span>{i.title}</span>}
                                      <NavItemBadge href={i.href} compact={compact} />
                                    </Link>
                                    {showChildren ? (
                                      <div className={`relative flex flex-col ${compact ? 'items-center' : ''} gap-1`}>
                                        {!compact && (
                                          <span aria-hidden className="pointer-events-none absolute left-1.5 top-1 bottom-1 w-px bg-border" />
                                        )}
                                        {childItems.map((c) => {
                                          const childActive = pathname?.startsWith(c.href)
                                          const childBase = compact ? 'w-10 h-8 justify-center' : 'w-full pl-5 pr-3 py-2 gap-2'
                                          return (
                                            <Link
                                              key={c.href}
                                              href={c.href}
                                              className={`relative text-sm font-medium rounded-lg inline-flex items-center ${childBase} ${
                                                childActive ? 'bg-sidebar-accent text-sidebar-accent-foreground shadow-xs' : 'text-muted-foreground hover:bg-sidebar-accent/70'
                                              } ${c.enabled === false ? 'pointer-events-none opacity-50' : ''}`}
                                              aria-disabled={c.enabled === false}
                                              title={compact ? c.title : undefined}
                                              data-menu-item-id={c.id ?? c.href}
                                              onClick={() => setMobileOpen(false)}
                                            >
                                              {childActive ? (
                                                <span aria-hidden className={`absolute ${compact ? 'left-[-20px]' : 'left-[-12px]'} top-2 w-1 h-5 rounded-r bg-foreground`} />
                                              ) : null}
                                              <span className="flex items-center justify-center shrink-0">
                                                {renderIcon(
                                                  c.icon,
                                                  c.iconName,
                                                  c.iconMarkup,
                                                  c.href.includes('/backend/entities/user/') && c.href.endsWith('/records') ? DataTableIcon : DefaultIcon,
                                                )}
                                              </span>
                                              {!compact && <span>{c.title}</span>}
                                              <NavItemBadge href={c.href} compact={compact} />
                                            </Link>
                                          )
                                        })}
                                      </div>
                                    ) : null}
                                  </React.Fragment>
                                )
                              })}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </nav>
                </>
              )
            })()}
        </div>
        <div className={`sticky bottom-0 bg-sidebar pb-1 ${injectionWrapper}`} data-sidebar-injection-wrapper="true">
          {shouldRenderSidebarInjectionSpots ? (
            <InjectionSpot
              spotId={BACKEND_SIDEBAR_NAV_FOOTER_INJECTION_SPOT_ID}
              context={injectionContext}
            />
          ) : null}
          {shouldRenderSidebarInjectionSpots ? (
            <StatusBadgeInjectionSpot
              spotId={GLOBAL_SIDEBAR_STATUS_BADGES_INJECTION_SPOT_ID}
              context={injectionContext}
            />
          ) : null}
          {shouldRenderSidebarInjectionSpots ? (
            <InjectionSpot
              spotId={BACKEND_SIDEBAR_FOOTER_INJECTION_SPOT_ID}
              context={injectionContext}
            />
          ) : null}
        </div>
      </div>
    )
  }

  function renderSectionAside() {
    let sections: SectionNavGroup[] | null = null
    let title = ''
    if (sidebarMode === 'settings' && resolvedSettingsSections && resolvedSettingsSections.length > 0) {
      sections = mergeSectionGroupsWithInjected(
        resolvedSettingsSections,
        settingsSidebarInjectedMenuItems,
        t,
      )
      title = settingsSectionTitle ?? t('backend.nav.settings', 'Settings')
    } else if (sidebarMode === 'profile' && resolvedProfileSections && resolvedProfileSections.length > 0) {
      sections = mergeSectionGroupsWithInjected(
        resolvedProfileSections,
        profileSidebarInjectedMenuItems,
        t,
      )
      title = profileSectionTitle ?? t('backend.nav.profile', 'Profile')
    }
    if (!sections) return null
    return (
      <div className="flex h-full flex-col gap-2">
        <div className={sidebarBlockPadding(false)}>
          <Link
            href="/backend"
            className="inline-flex items-center gap-2 rounded-lg px-2 py-2 text-sm font-semibold text-foreground transition-colors hover:bg-muted"
            data-testid="appshell-section-back-to-main"
            aria-label={t('backend.nav.backToMain', 'Back to Main')}
          >
            <ChevronLeft className="size-4 shrink-0" aria-hidden />
            <span className="truncate">{title}</span>
          </Link>
        </div>
        <div className="min-h-0 flex-1">
          {renderSectionSidebar(sections, title, false, true, true)}
        </div>
      </div>
    )
  }

  const isSectionView =
    (sidebarMode === 'settings' && !!resolvedSettingsSections && resolvedSettingsSections.length > 0) ||
    (sidebarMode === 'profile' && !!resolvedProfileSections && resolvedProfileSections.length > 0)
  const gridColsClass = embedded
    ? 'lg:grid-cols-1'
    : isSectionView
      ? (effectiveCollapsed ? 'lg:grid-cols-[80px_240px_1fr]' : 'lg:grid-cols-[240px_240px_1fr]')
      : (effectiveCollapsed ? 'lg:grid-cols-[80px_1fr]' : 'lg:grid-cols-[240px_1fr]')
  const headerCtxValue = React.useMemo(() => ({
    setBreadcrumb: setHeaderBreadcrumb,
    setTitle: setHeaderTitle,
    setContentWidth,
  }), [])
  const contentMaxWidthClass = contentWidth === 'full' ? 'max-w-none' : 'max-w-screen-2xl'
  const renderedTopbarInjectedActions = React.useMemo(
    () =>
      topbarInjectedMenuItems.map((item) => {
        const label = resolveInjectedMenuLabel(item, t)
        if (item.href) {
          return (
            <Link
              key={item.id}
              href={item.href}
              className="inline-flex items-center rounded border px-2 py-1 text-xs hover:bg-accent hover:text-accent-foreground"
              data-menu-item-id={item.id}
            >
              {label}
            </Link>
          )
        }
        return (
          <Button
            key={item.id}
            type="button"
            variant="outline"
            size="sm"
            data-menu-item-id={item.id}
            onClick={() => item.onClick?.()}
          >
            {label}
          </Button>
        )
      }),
    [t, topbarInjectedMenuItems],
  )

  return (
    <HeaderContext.Provider value={headerCtxValue}>
    <SidebarCollapseContext.Provider value={sidebarCollapseValue}>
    <div
      className={`relative min-h-svh lg:grid transition-[grid-template-columns] duration-200 ease-out ${gridColsClass}`}
      data-embedded={embedded ? 'true' : undefined}
      data-testid="appshell-root"
      style={{
        '--topbar-height': '61px',
        // Left offset of the content column (sidebar, plus the section sidebar on
        // settings/profile routes). Exposed so full-bleed pages — e.g. the
        // workflow visual editor — can size themselves to the content column with
        // `calc(100vw - var(--app-content-offset))` instead of being capped by
        // `main`'s centered max-width. Only meaningful at `lg` and up, where the
        // grid (and the sidebar) is active.
        '--app-content-offset': embedded ? '0px' : isSectionView ? `calc(${asideWidth} + 240px)` : asideWidth,
      } as React.CSSProperties}
    >
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-tooltip focus:rounded-md focus:border focus:bg-background focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground focus:shadow-focus"
      >
        {t('appShell.skipToMainContent', 'Skip to main content')}
      </a>
      {embedded ? null : (<>
      {/* Desktop sidebar collapse/expand toggle — sits on the divider line between
          sidebar and content, like Notion/Vercel. Hidden on mobile (hamburger in
          topbar handles the drawer). */}
      <button
        type="button"
        onClick={() => setCollapsed((c) => !c)}
        aria-label={t('appShell.toggleSidebar')}
        className="hidden lg:flex fixed top-4 z-dropdown size-7 items-center justify-center rounded-md border bg-background text-muted-foreground shadow-sm transition-all hover:text-foreground hover:bg-muted focus:outline-none focus-visible:shadow-focus"
        style={{ left: `calc(${asideWidth} - 14px)` }}
      >
        {effectiveCollapsed ? <PanelLeftOpen className="size-4" /> : <PanelLeftClose className="size-4" />}
      </button>
      {/* Desktop main sidebar */}
      <aside ref={sidebarAsideRef} className={`${asideClassesBase} px-0 hidden lg:block lg:sticky lg:top-0 lg:h-svh lg:self-start lg:overflow-hidden lg:relative transition-[width] duration-200 ease-out`} style={{ width: asideWidth }}>
        {renderSidebar(effectiveCollapsed, false, isSectionView)}
        {/* Scroll affordance — gradient fade + clickable chevron that flips up when
            the user reaches the bottom and disappears when nothing is scrollable
            (#1803). Clicking the chevron scrolls the inner sidebar container to
            top/bottom (`prefers-reduced-motion: reduce` collapses to instant
            scrolling). The wrapper is `pointer-events-none` so the gradient fade
            doesn't block hover/click on the rendered nav items behind it; the
            IconButton restores `pointer-events-auto` so it stays interactive. */}
        {sidebarScrollState !== 'none' ? (
          <div
            className="pointer-events-none absolute inset-x-0 bottom-0 flex h-10 items-end justify-center bg-gradient-to-t from-background via-background/80 to-transparent pb-1.5"
          >
            {/* The IconButton owns hover/focus affordance; the inner span owns the
                rotate transition so it doesn't fight with the animate-bounce
                keyframes (both target `transform`). */}
            <IconButton
              type="button"
              variant="ghost"
              size="sm"
              data-testid="sidebar-scroll-chevron"
              data-sidebar-scroll-chevron={sidebarScrollState}
              aria-label={
                sidebarScrollState === 'up'
                  ? t('ui.sidebar.chevron.scrollTop', 'Scroll to top')
                  : t('ui.sidebar.chevron.scrollBottom', 'Scroll to bottom')
              }
              className="pointer-events-auto text-muted-foreground hover:text-foreground"
              onClick={() => handleSidebarChevronScroll(sidebarScrollState === 'up' ? 'top' : 'bottom')}
            >
              <span
                className={`inline-flex transition-transform duration-300 ${sidebarScrollState === 'up' ? 'rotate-180' : ''}`}
              >
                <ChevronDown className="size-4 animate-bounce" />
              </span>
            </IconButton>
          </div>
        ) : null}
      </aside>

      {/* Desktop section sidebar (Option B two-level) — sits beside the main sidebar
          when the user is on settings/profile routes. Mobile drawer keeps the
          original swap behavior to fit the narrow width. */}
      {isSectionView ? (
        <aside
          className={`${asideClassesBase} px-0 hidden lg:block lg:sticky lg:top-0 lg:h-svh lg:self-start lg:overflow-hidden lg:relative`}
          style={{ width: '240px' }}
          data-testid="appshell-section-sidebar"
        >
          {renderSectionAside()}
          {/* Static bottom fade — covers the native iOS scroll indicator and signals
              that the section list is scrollable. Same look as the main sidebar's
              affordance but without the chevron / scroll-state machinery. */}
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-background via-background/80 to-transparent"
          />
        </aside>
      ) : null}
      </>)}

      <div className="flex min-h-svh flex-col min-w-0 bg-canvas">
        <div className="sticky top-0 z-sticky flex max-h-svh flex-col" data-testid="appshell-sticky-top">
          <header className="relative z-10 shrink-0 border-b bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/80 px-3 sm:px-4 lg:px-6 py-3 flex items-center justify-between gap-2 sm:gap-3">
          <div
            data-testid="backend-chrome-ready"
            data-ready={isChromeReady ? 'true' : 'false'}
            className="hidden"
          />
          <div className="flex items-center gap-2 min-w-0">
            {/* Mobile menu button */}
            {embedded ? null : (
              <IconButton variant="ghost" size="sm" className="lg:hidden" aria-label={t('appShell.openMenu')} onClick={() => setMobileOpen(true)}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M3 6h18M3 12h18M3 18h18"/></svg>
              </IconButton>
            )}
            {/* Header breadcrumb: always starts with Dashboard */}
            {(() => {
              const dashboardLabel = t('dashboard.title')
              const root: Breadcrumb = [{ label: dashboardLabel, href: '/backend' }]
              let rest: Breadcrumb = []
              if (headerBreadcrumb && headerBreadcrumb.length) {
                const first = headerBreadcrumb[0]
                const dup = first && (first.href === '/backend' || first.label === dashboardLabel || first.label?.toLowerCase() === 'dashboard')
                rest = dup ? headerBreadcrumb.slice(1) : headerBreadcrumb
              } else if (headerTitle) {
                rest = [{ label: headerTitle }]
              }
              const items = [...root, ...rest]
              if (items.length === 0) return null
              const home = items[0]
              const current = items.length > 1 ? items[items.length - 1] : null
              const mid = items.slice(1, -1)
              const hasMid = mid.length > 0
              return (
                <BreadcrumbNav divider="arrow" className="ml-2 lg:ml-3 text-sm">
                  <BreadcrumbList className="[&_[data-slot=breadcrumb-separator]_svg]:size-4">
                    <BreadcrumbItem>
                      {home.href && current ? (
                        <BreadcrumbLink asChild aria-label={home.label}>
                          <Link href={home.href}>
                            <Home className="size-4" aria-hidden="true" />
                          </Link>
                        </BreadcrumbLink>
                      ) : (
                        <BreadcrumbPage>
                          <Home className="size-4" aria-hidden="true" />
                          <span className="sr-only">{home.label}</span>
                        </BreadcrumbPage>
                      )}
                    </BreadcrumbItem>
                    {current ? (
                      <>
                        {hasMid ? (
                          <>
                            <BreadcrumbSeparator className="md:hidden" />
                            <BreadcrumbItem className="md:hidden">
                              <BreadcrumbEllipsis aria-label={t('appShell.breadcrumb.collapsed', { count: mid.length })} />
                            </BreadcrumbItem>
                            {mid.map((b, i) => (
                              <React.Fragment key={`mid-${i}`}>
                                <BreadcrumbSeparator className="hidden md:inline-flex" />
                                <BreadcrumbItem className="hidden md:inline-flex">
                                  {b.href ? (
                                    <BreadcrumbLink asChild title={b.label}>
                                      <Link href={b.href}>{b.label}</Link>
                                    </BreadcrumbLink>
                                  ) : (
                                    <BreadcrumbLink title={b.label} aria-disabled="true" tabIndex={-1}>
                                      {b.label}
                                    </BreadcrumbLink>
                                  )}
                                </BreadcrumbItem>
                              </React.Fragment>
                            ))}
                          </>
                        ) : null}
                        <BreadcrumbSeparator />
                        <BreadcrumbItem>
                          <BreadcrumbPage title={current.label}>{current.label}</BreadcrumbPage>
                        </BreadcrumbItem>
                      </>
                    ) : null}
                  </BreadcrumbList>
                </BreadcrumbNav>
              )
            })()}
          </div>
          <div className="flex items-center gap-1.5 sm:gap-2 md:gap-3 text-sm shrink-0">
            <StatusBadgeInjectionSpot
              spotId={GLOBAL_HEADER_STATUS_INDICATORS_INJECTION_SPOT_ID}
              context={injectionContext}
            />
            <InjectionSpot
              spotId={BACKEND_TOPBAR_ACTIONS_INJECTION_SPOT_ID}
              context={injectionContext}
            />
            {renderedTopbarInjectedActions}
            {embedded ? null : <AiAssistantLauncher variant="topbar" />}
            {embedded ? null : rightHeaderSlot ? (
              rightHeaderSlot
            ) : (
              <span className="opacity-80">{email || t('appShell.userFallback')}</span>
            )}
          </div>
          </header>
          <div id={APP_SHELL_SUBHEADER_SLOT_ID} data-slot="app-shell-subheader" className="shrink-0 empty:hidden" />
          <div
            data-testid="appshell-conflict-banner-slot"
            className={`pointer-events-none shrink-0 mx-auto w-full ${contentMaxWidthClass} px-4 lg:px-6 pt-3 empty:hidden`}
          >
            <RecordConflictBanner />
          </div>
          <ProgressTopBar t={t} completedAutoHideMs={progressCompletedAutoHideMs} />
          <ClientBulkOperationSwitchGuard />
        </div>
        <main id="main-content" tabIndex={-1} className={`flex-1 p-4 lg:p-6 mx-auto w-full ${contentMaxWidthClass}`}>
          <InjectionSpot spotId={BACKEND_NAV_BADGES_INJECTION_SPOT_ID} context={injectionContext} />
          <InjectionSpot spotId={BACKEND_LAYOUT_TOP_INJECTION_SPOT_ID} context={injectionContext} />
          <FlashMessages />
          <PartialIndexBanner />
          <LastOperationBanner />
          <InjectionSpot spotId={BACKEND_RECORD_CURRENT_INJECTION_SPOT_ID} context={recordInjectionContext} />
          <InjectionSpot
            spotId={LEGACY_GLOBAL_MUTATION_INJECTION_SPOT_ID}
            context={injectionContext}
          />
          <div id="om-top-banners" className="mb-3 space-y-2 empty:hidden" />
          <OrganizationScopeBoundary active>
            <BackendRecordInjectionContextProvider setCurrentRecordInjectionContext={setCurrentRecordInjectionContext}>
              {children}
            </BackendRecordInjectionContextProvider>
          </OrganizationScopeBoundary>
          <InjectionSpot spotId={BACKEND_LAYOUT_FOOTER_INJECTION_SPOT_ID} context={injectionContext} />
        </main>
        {hideFooter || embedded ? null : (
          <footer className="border-t bg-background/80 backdrop-blur supports-[backdrop-filter]:bg-background/80 px-4 py-1 flex flex-wrap items-center justify-end gap-4">
            {version ? (
              <span className="text-xs text-muted-foreground">
                {t('appShell.version', { version })}
              </span>
            ) : null}
            <nav className="flex items-center gap-3 text-xs text-muted-foreground">
              <Link href="/terms" className="transition hover:text-foreground">
                {t('common.terms')}
              </Link>
              <Link href="/privacy" className="transition hover:text-foreground">
                {t('common.privacy')}
              </Link>
            </nav>
          </footer>
        )}
      </div>

      {/* Mobile drawer */}
      {mobileOpen && !embedded && (
        <div className="lg:hidden fixed inset-0 z-modal">
          <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={() => setMobileOpen(false)} aria-hidden="true" />
          <aside className="absolute left-0 top-0 flex h-full w-[280px] max-w-[85vw] flex-col bg-sidebar border-r shadow-lg overflow-hidden">
            <div className="shrink-0 flex items-center justify-between gap-2 border-b px-4 py-3">
              <Link href="/backend" className="flex items-center gap-2 min-w-0 text-sm font-semibold" onClick={() => setMobileOpen(false)} aria-label={t('appShell.goToDashboard')}>
                <ShellBrandLogo logo={resolvedLogo} darkLogo={resolvedDarkLogo} brandName={resolvedBrandName} mobile unoptimized={resolvedLogoBypassesOptimization} />
                <span className="truncate">{resolvedBrandName}</span>
              </Link>
              <IconButton variant="ghost" size="sm" onClick={() => setMobileOpen(false)} aria-label={t('appShell.closeMenu')}>
                <X className="size-4" />
              </IconButton>
            </div>
            {mobileSidebarSlot && (
              <div className="shrink-0 border-b px-3 py-2">
                {mobileSidebarSlot}
              </div>
            )}
            {sidebarMode !== 'main' ? (
              <div className="shrink-0 flex items-center gap-5 border-b px-4 pt-3 pb-0" role="tablist">
                {([
                  { id: 'main' as const, label: t('backend.nav.main', 'Main') },
                  {
                    id: 'section' as const,
                    label:
                      sidebarMode === 'settings'
                        ? settingsSectionTitle ?? t('backend.nav.settings', 'Settings')
                        : profileSectionTitle ?? t('backend.nav.profile', 'Profile'),
                  },
                ]).map((tab) => {
                  const isActive =
                    tab.id === 'main' ? mobileDrawerView === 'main' : mobileDrawerView === 'auto'
                  const tabId = `mobile-drawer-tab-${tab.id}`
                  return (
                    <button
                      key={tab.id}
                      id={tabId}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      aria-controls="mobile-drawer-tabpanel"
                      onClick={() => setMobileDrawerView(tab.id === 'main' ? 'main' : 'auto')}
                      className="relative inline-flex items-center pb-2 text-sm font-medium leading-5 tracking-tight transition-colors outline-none focus-visible:shadow-focus data-[active=true]:text-foreground data-[active=false]:text-muted-foreground hover:text-foreground"
                      data-active={isActive}
                    >
                      <span>{tab.label}</span>
                      {isActive ? (
                        <span
                          className="absolute -bottom-px left-0 right-0 h-0.5 bg-accent-indigo"
                          aria-hidden="true"
                        />
                      ) : null}
                    </button>
                  )
                })}
              </div>
            ) : null}
            <div
              id="mobile-drawer-tabpanel"
              role={sidebarMode !== 'main' ? 'tabpanel' : undefined}
              aria-labelledby={
                sidebarMode !== 'main'
                  ? `mobile-drawer-tab-${mobileDrawerView === 'main' ? 'main' : 'section'}`
                  : undefined
              }
              className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden py-3"
            >
              {/* Force expanded sidebar in mobile drawer, hide its header and collapse toggle */}
              {renderSidebar(false, true, mobileDrawerView === 'main')}
            </div>
          </aside>
        </div>
      )}
    </div>
    <UmesDevToolsPanel />
    </SidebarCollapseContext.Provider>
    </HeaderContext.Provider>
  )
}

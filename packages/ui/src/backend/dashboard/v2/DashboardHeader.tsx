"use client"

import * as React from 'react'
import { createPortal } from 'react-dom'
import { Building2, ChevronDown, LayoutGrid, Lock, Plus, RefreshCw, Sparkles, Star, Users } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import { Dropdown, DropdownContent, DropdownEmpty, DropdownGroup, DropdownInput, DropdownItem, DropdownList, DropdownSeparator, DropdownTrigger } from '@open-mercato/ui/primitives/dropdown'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Popover, PopoverContent, PopoverTrigger } from '@open-mercato/ui/primitives/popover'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { Switch } from '@open-mercato/ui/primitives/switch'
import { Tag } from '@open-mercato/ui/primitives/tag'
import type { DashboardHomeMode } from '../events'
import type { DashboardGlobalDateRange } from '@open-mercato/shared/modules/dashboard/widgets'
import { DateRangePicker } from './DateRangePicker'
import { useAppShellSubheaderSlot } from '../../appShellSlots'
import type { DashboardPreset, SharedDashboardView } from './DashboardScreenV2'

/** `homeDefault` value meaning the brief opens first; saved views use their id. */
export const DASHBOARD_HOME_BRIEF = 'brief'

export function sharedViewKey(view: Pick<SharedDashboardView, 'ownerUserId' | 'presetId'>): string {
  return `${view.ownerUserId}:${view.presetId}`
}

/** Who one of the user's own views is shared with. */
export type ViewShareAudience = 'organization' | 'selected'
/** The audience picked while creating a view; a chosen list of people is set later in the share dialog. */
export type NewViewAudience = 'private' | 'organization'
type CreateView = (name: string, audience?: NewViewAudience) => void | Promise<boolean | void>

export type DashboardHeaderProps = {
  busy?: boolean
  dateRange: DashboardGlobalDateRange
  canConfigure: boolean
  editing: boolean
  editingName: string | null
  presets: DashboardPreset[]
  activePresetId: string | null
  maxPresets: number
  sharedViews: SharedDashboardView[]
  /** The user's own views that are shared, by preset id; a view missing here is private. */
  ownShares?: Record<string, ViewShareAudience>
  activeSharedKey: string | null
  onSelectPreset: (id: string) => void
  onSelectShared: (view: SharedDashboardView) => void
  /** Creates an empty saved view with this name and opens it for editing. */
  onCreateView: CreateView
  /** Whether the user may open a view to the whole organization; adds the audience choice to view creation. */
  canShareOrganization?: boolean
  onDateRangeChange: (next: DashboardGlobalDateRange) => void
  /** Filters of the open view, shown as a second row under the bar. */
  filterRow?: React.ReactNode
  onRefreshAll: () => void
  homeMode?: DashboardHomeMode
  /** Whether the brief widget is in the catalog; without it the tabs list only saved views. */
  briefAvailable?: boolean
  onSelectBrief?: () => void
  /** `brief` or a saved view id; what opens when the dashboard loads. */
  homeDefault?: string | null
  /** Whether the floating tool dock is shown; the toggle appears only when `onToggleTools` is set. */
  toolsVisible?: boolean
  onToggleTools?: () => void
}

export function DashboardHeader({
  dateRange,
  canConfigure,
  editing,
  editingName,
  presets,
  activePresetId,
  maxPresets,
  sharedViews,
  ownShares,
  activeSharedKey,
  onSelectPreset,
  onSelectShared,
  onCreateView,
  canShareOrganization = false,
  onDateRangeChange,
  onRefreshAll,
  homeMode = 'grid',
  briefAvailable = false,
  onSelectBrief,
  homeDefault = null,
  toolsVisible = true,
  onToggleTools,
  filterRow,
  busy = false,
}: DashboardHeaderProps) {
  const t = useT()
  const slot = useAppShellSubheaderSlot()
  if (slot === undefined) return null
  const barClass = slot ? DOCKED_BAR_CLASS : INLINE_BAR_CLASS
  const place = (node: React.ReactElement) => (slot ? createPortal(node, slot) : node)

  if (editing) {
    return place(
      <header className={barClass} inert={busy} aria-busy={busy}>
        <div className="flex min-w-0 items-center gap-3">
          <h1 className="truncate text-lg tracking-tight text-foreground">
            {editingName
              ? t('dashboard.v2.edit.editingView', { name: editingName })
              : t('dashboard.v2.edit.editingDashboard')}
          </h1>
          <Tag variant="neutral">{t('dashboard.v2.edit.draft')}</Tag>
        </div>
      </header>
    )
  }

  const briefActive = homeMode === 'brief' && !activeSharedKey
  const activePreset = !briefActive && !activeSharedKey ? presets.find((preset) => preset.id === activePresetId) ?? null : null
  return place(
    <>
    <header className={barClass} inert={busy} aria-busy={busy}>
      <ViewTabs
        briefAvailable={briefAvailable && !!onSelectBrief}
        briefActive={briefActive}
        presets={presets}
        activePresetId={activePreset?.id ?? null}
        sharedViews={sharedViews}
        ownShares={ownShares ?? NO_SHARES}
        activeSharedKey={activeSharedKey}
        homeDefault={homeDefault ?? DASHBOARD_HOME_BRIEF}
        canCreate={canConfigure}
        atLimit={presets.length >= maxPresets}
        onSelectBrief={onSelectBrief ?? (() => {})}
        onSelectPreset={onSelectPreset}
        onSelectShared={onSelectShared}
        onCreateView={onCreateView}
        canShareOrganization={canShareOrganization}
      />
      <div className="ml-auto flex shrink-0 items-center gap-2">
        {onToggleTools ? (
          <label className="hidden cursor-pointer items-center gap-2 pr-2 text-sm text-muted-foreground sm:flex">
            <Switch checked={toolsVisible} onCheckedChange={() => onToggleTools()} aria-label={t('dashboard.v2.toolbar.toggle')} />
            {t('dashboard.v2.toolbar.toggle')}
          </label>
        ) : null}
        <DateRangePicker value={dateRange} onChange={onDateRangeChange} />
        <IconButton type="button" variant="ghost" size="lg" onClick={onRefreshAll} aria-label={t('dashboard.v2.refreshAll')} title={t('dashboard.v2.refreshAll')}>
          <RefreshCw className="size-4" />
        </IconButton>
      </div>
    </header>
    {filterRow ? (
      <div className={slot ? FILTER_ROW_DOCKED_CLASS : FILTER_ROW_INLINE_CLASS} data-slot="view-filter-row" inert={busy}>{filterRow}</div>
    ) : null}
    </>
  )
}

/**
 * The bar is portaled into the app shell slot under the top bar: full width, white, a bottom border from
 * edge to edge, and lower than the top bar. Outside the shell it renders inline with the same look.
 */
const BAR_BASE_CLASS = 'flex h-14 items-center gap-3 border-b border-border bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/80'
const FILTER_ROW_BASE_CLASS = 'border-b border-border bg-background/95 py-2 backdrop-blur supports-[backdrop-filter]:bg-background/80'
const FILTER_ROW_DOCKED_CLASS = `${FILTER_ROW_BASE_CLASS} px-3 sm:px-4 lg:px-6`
const FILTER_ROW_INLINE_CLASS = `${FILTER_ROW_BASE_CLASS} px-4`
const DOCKED_BAR_CLASS = `${BAR_BASE_CLASS} px-3 sm:px-4 lg:px-6`
const INLINE_BAR_CLASS = `${BAR_BASE_CLASS} px-4`

const SHARED_VALUE_PREFIX = 'shared:'
const NO_SHARES: Record<string, ViewShareAudience> = {}
/** The search field appears once the list is long enough to need it. */
const VIEW_SEARCH_THRESHOLD = 7

type ViewTabsProps = {
  briefAvailable: boolean
  briefActive: boolean
  presets: DashboardPreset[]
  activePresetId: string | null
  sharedViews: SharedDashboardView[]
  ownShares: Record<string, ViewShareAudience>
  activeSharedKey: string | null
  homeDefault: string
  canCreate: boolean
  atLimit: boolean
  onSelectBrief: () => void
  onSelectPreset: (id: string) => void
  onSelectShared: (view: SharedDashboardView) => void
  onCreateView: CreateView
  canShareOrganization: boolean
}

/**
 * The open view is the title of the bar and the switcher at once: its name with a chevron opens a list of
 * the brief, the user's saved views and the views shared with them. The view that opens by default is
 * listed first and carries a star, so the brief leads the list only while it is the default; a view shared
 * by someone else carries a lock with its owner, and the user's own shared views an icon for
 * their audience (people for a chosen list, a building for the whole organization).
 */
function ViewTabs({ briefAvailable, briefActive, presets, activePresetId, sharedViews, ownShares, activeSharedKey, homeDefault, canCreate, atLimit, onSelectBrief, onSelectPreset, onSelectShared, onCreateView, canShareOrganization }: ViewTabsProps) {
  const t = useT()
  const [open, setOpen] = React.useState(false)
  const value = briefActive ? DASHBOARD_HOME_BRIEF : activeSharedKey ? `${SHARED_VALUE_PREFIX}${activeSharedKey}` : activePresetId ?? ''
  const select = (next: string) => {
    setOpen(false)
    if (next === value) return
    if (next === DASHBOARD_HOME_BRIEF) return onSelectBrief()
    if (next.startsWith(SHARED_VALUE_PREFIX)) {
      const key = next.slice(SHARED_VALUE_PREFIX.length)
      const view = sharedViews.find((candidate) => sharedViewKey(candidate) === key)
      if (view) onSelectShared(view)
      return
    }
    onSelectPreset(next)
  }
  const briefLabel = t('dashboard.v2.mode.brief')
  const briefItems = briefAvailable ? [{ id: DASHBOARD_HOME_BRIEF, name: briefLabel, icon: <Sparkles className="size-4" /> }] : []
  const savedItems = presets.map((preset) => ({ id: preset.id, name: preset.name, icon: <LayoutGrid className="size-4" /> }))
  const defaultItems = savedItems.filter((item) => item.id === homeDefault)
  const own = [...defaultItems, ...briefItems, ...savedItems.filter((item) => item.id !== homeDefault)]
  const shared = sharedViews.map((view) => ({ id: `${SHARED_VALUE_PREFIX}${sharedViewKey(view)}`, name: view.name, owner: view.ownerLabel ?? null }))
  const current = own.find((item) => item.id === value) ?? shared.find((item) => item.id === value) ?? null
  const currentIsShared = value.startsWith(SHARED_VALUE_PREFIX)
  const defaultNote = t('dashboard.v2.views.isDefault')
  const audienceMark = (id: string) => {
    const audience = ownShares[id]
    if (!audience) return null
    const label = t(audience === 'organization' ? 'dashboard.v2.views.sharedWithEveryone' : 'dashboard.v2.views.sharedWithSome')
    const Icon = audience === 'organization' ? Building2 : Users
    return <span title={label} className="inline-flex"><Icon className="size-3.5 shrink-0 text-muted-foreground" aria-label={label} /></span>
  }
  const hasItems = own.length > 0 || shared.length > 0
  return (
    <div className="flex min-w-0 items-center gap-1">
      {hasItems ? (
        <Dropdown open={open} onOpenChange={setOpen}>
          <DropdownTrigger asChild>
            <Button type="button" variant="ghost" className="min-w-0 shrink gap-2 px-2 text-lg font-normal tracking-tight" aria-label={`${t('dashboard.v2.views.label')}: ${current?.name ?? ''}`} title={current?.name} data-slot="view-switcher">
              {currentIsShared ? <Lock className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" /> : null}
              <span className="truncate">{current?.name ?? t('dashboard.v2.views.label')}</span>
              {current && homeDefault === current.id ? <Star className="size-3.5 shrink-0 fill-current text-muted-foreground" aria-hidden="true" /> : null}
              {current && !currentIsShared ? audienceMark(current.id) : null}
              <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            </Button>
          </DropdownTrigger>
          <DropdownContent align="start" aria-label={t('dashboard.v2.views.label')} commandProps={{ label: t('dashboard.v2.views.label') }}>
            {own.length + shared.length > VIEW_SEARCH_THRESHOLD ? (
              <DropdownInput aria-label={t('dashboard.v2.views.search')} placeholder={t('dashboard.v2.views.search')} />
            ) : null}
            <DropdownList className="p-2">
              <DropdownEmpty>{t('dashboard.v2.views.empty')}</DropdownEmpty>
              {own.length > 0 ? (
                <DropdownGroup>
                  {own.map((item) => (
                    <DropdownItem
                      key={item.id}
                      value={`${item.name} ${item.id}`}
                      checked={item.id === value}
                      leading={item.icon}
                      badge={homeDefault === item.id || ownShares[item.id] ? (
                        <span className="flex items-center gap-2">
                          {audienceMark(item.id)}
                          {homeDefault === item.id ? <Star className="size-3.5 fill-current text-muted-foreground" aria-label={defaultNote} /> : null}
                        </span>
                      ) : undefined}
                      onSelect={() => select(item.id)}
                    >
                      {item.name}
                    </DropdownItem>
                  ))}
                </DropdownGroup>
              ) : null}
              {own.length > 0 && shared.length > 0 ? <DropdownSeparator /> : null}
              {shared.length > 0 ? (
                <DropdownGroup heading={t('dashboard.v2.views.shared')}>
                  {shared.map((item) => (
                    <DropdownItem
                      key={item.id}
                      value={`${item.name} ${item.id}`}
                      checked={item.id === value}
                      leading={<Lock className="size-4" />}
                      sublabel={item.owner ?? undefined}
                      onSelect={() => select(item.id)}
                    >
                      {item.name}
                    </DropdownItem>
                  ))}
                </DropdownGroup>
              ) : null}
            </DropdownList>
          </DropdownContent>
        </Dropdown>
      ) : null}
      {canCreate ? <NewViewPopover atLimit={atLimit} onCreate={onCreateView} canShareOrganization={canShareOrganization} /> : null}
    </div>
  )
}

function NewViewPopover({ atLimit, onCreate, canShareOrganization }: { atLimit: boolean; onCreate: CreateView; canShareOrganization: boolean }) {
  const t = useT()
  const [open, setOpen] = React.useState(false)
  const [name, setName] = React.useState('')
  const [audience, setAudience] = React.useState<NewViewAudience>('private')
  const trimmed = name.trim()
  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!trimmed || atLimit) return
    setOpen(false)
    // Keep the entered name and audience available for a retry if persistence fails.
    if (await onCreate(trimmed, canShareOrganization ? audience : 'private') === false) return
    setName('')
    setAudience('private')
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <IconButton type="button" variant="ghost" size="lg" className="text-muted-foreground" aria-label={t('dashboard.v2.views.add')} title={t('dashboard.v2.views.add')}>
          <Plus className="size-4" />
        </IconButton>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 p-3">
        {atLimit ? (
          <p className="text-sm text-muted-foreground">{t('dashboard.v2.presets.limitReached')}</p>
        ) : (
          <form onSubmit={submit} className="space-y-3">
            <div className="flex items-center gap-2">
              <Input
                autoFocus
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={t('dashboard.v2.presets.namePlaceholder')}
                aria-label={t('dashboard.v2.views.add')}
              />
              <Button type="submit" disabled={!trimmed}>{t('dashboard.v2.views.create')}</Button>
            </div>
            {canShareOrganization ? (
              <div className="flex justify-end">
                <SegmentedControl size="sm" value={audience} onValueChange={(next) => setAudience(next as NewViewAudience)} aria-label={t('dashboard.v2.views.audience.label')}>
                  <SegmentedControlItem value="private" className="gap-1.5">
                    <Lock className="size-3.5" aria-hidden="true" />
                    {t('dashboard.v2.views.audience.private')}
                  </SegmentedControlItem>
                  <SegmentedControlItem value="organization" className="gap-1.5">
                    <Building2 className="size-3.5" aria-hidden="true" />
                    {t('dashboard.v2.views.audience.organization')}
                  </SegmentedControlItem>
                </SegmentedControl>
              </div>
            ) : null}
          </form>
        )}
      </PopoverContent>
    </Popover>
  )
}

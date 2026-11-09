"use client"

import * as React from 'react'
import { createPortal } from 'react-dom'
import { Lock, Plus, RefreshCw, Star } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { Button } from '@open-mercato/ui/primitives/button'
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

export type DashboardHeaderProps = {
  dateRange: DashboardGlobalDateRange
  canConfigure: boolean
  editing: boolean
  editingName: string | null
  presets: DashboardPreset[]
  activePresetId: string | null
  maxPresets: number
  sharedViews: SharedDashboardView[]
  activeSharedKey: string | null
  onSelectPreset: (id: string) => void
  onSelectShared: (view: SharedDashboardView) => void
  /** Creates an empty saved view with this name and opens it for editing. */
  onCreateView: (name: string) => void
  onDateRangeChange: (next: DashboardGlobalDateRange) => void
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
  activeSharedKey,
  onSelectPreset,
  onSelectShared,
  onCreateView,
  onDateRangeChange,
  onRefreshAll,
  homeMode = 'grid',
  briefAvailable = false,
  onSelectBrief,
  homeDefault = null,
  toolsVisible = true,
  onToggleTools,
}: DashboardHeaderProps) {
  const t = useT()
  const slot = useAppShellSubheaderSlot()
  if (slot === undefined) return null
  const barClass = slot ? DOCKED_BAR_CLASS : INLINE_BAR_CLASS
  const place = (node: React.ReactElement) => (slot ? createPortal(node, slot) : node)

  if (editing) {
    return place(
      <header className={barClass}>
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
    <header className={barClass}>
      <ViewTabs
        briefAvailable={briefAvailable && !!onSelectBrief}
        briefActive={briefActive}
        presets={presets}
        activePresetId={activePreset?.id ?? null}
        sharedViews={sharedViews}
        activeSharedKey={activeSharedKey}
        homeDefault={homeDefault ?? DASHBOARD_HOME_BRIEF}
        canCreate={canConfigure}
        atLimit={presets.length >= maxPresets}
        onSelectBrief={onSelectBrief ?? (() => {})}
        onSelectPreset={onSelectPreset}
        onSelectShared={onSelectShared}
        onCreateView={onCreateView}
      />
      <div className="ml-auto flex shrink-0 items-center gap-2">
        {onToggleTools ? (
          <label className="flex cursor-pointer items-center gap-2 pr-2 text-sm text-muted-foreground">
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
  )
}

/**
 * The bar is portaled into the app shell slot under the top bar: full width, white, a bottom border from
 * edge to edge, and lower than the top bar. Outside the shell it renders inline with the same look.
 */
const BAR_BASE_CLASS = 'flex h-14 items-center gap-3 border-b border-border bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/80'
const DOCKED_BAR_CLASS = `${BAR_BASE_CLASS} px-3 sm:px-4 lg:px-6`
const INLINE_BAR_CLASS = `${BAR_BASE_CLASS} px-4`

const SHARED_VALUE_PREFIX = 'shared:'
const VIEW_ITEM_CLASS = 'h-8 gap-1.5 px-3 text-sm data-[state=checked]:font-medium'

type ViewTabsProps = {
  briefAvailable: boolean
  briefActive: boolean
  presets: DashboardPreset[]
  activePresetId: string | null
  sharedViews: SharedDashboardView[]
  activeSharedKey: string | null
  homeDefault: string
  canCreate: boolean
  atLimit: boolean
  onSelectBrief: () => void
  onSelectPreset: (id: string) => void
  onSelectShared: (view: SharedDashboardView) => void
  onCreateView: (name: string) => void
}

/** The brief and every saved view in one segmented control; the one that opens by default carries a star. */
function ViewTabs({ briefAvailable, briefActive, presets, activePresetId, sharedViews, activeSharedKey, homeDefault, canCreate, atLimit, onSelectBrief, onSelectPreset, onSelectShared, onCreateView }: ViewTabsProps) {
  const t = useT()
  const value = briefActive ? DASHBOARD_HOME_BRIEF : activeSharedKey ? `${SHARED_VALUE_PREFIX}${activeSharedKey}` : activePresetId ?? ''
  const handleChange = (next: string) => {
    if (next === DASHBOARD_HOME_BRIEF) return onSelectBrief()
    if (next.startsWith(SHARED_VALUE_PREFIX)) {
      const key = next.slice(SHARED_VALUE_PREFIX.length)
      const view = sharedViews.find((candidate) => sharedViewKey(candidate) === key)
      if (view) onSelectShared(view)
      return
    }
    onSelectPreset(next)
  }
  const defaultMarker = (
    <>
      <Star className="size-3.5 fill-current" aria-hidden="true" />
      <span className="sr-only">{t('dashboard.v2.views.isDefault')}</span>
    </>
  )
  const hasItems = briefAvailable || presets.length > 0 || sharedViews.length > 0
  return (
    <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
      {hasItems ? (
        <SegmentedControl value={value} onValueChange={handleChange} aria-label={t('dashboard.v2.views.label')} className="h-9 shrink-0">
          {briefAvailable ? (
            <SegmentedControlItem value={DASHBOARD_HOME_BRIEF} className={VIEW_ITEM_CLASS}>
              {t('dashboard.v2.mode.brief')}
              {homeDefault === DASHBOARD_HOME_BRIEF ? defaultMarker : null}
            </SegmentedControlItem>
          ) : null}
          {presets.map((preset) => (
            <SegmentedControlItem key={preset.id} value={preset.id} aria-label={preset.name} className={cn(VIEW_ITEM_CLASS, 'max-w-56')}>
              <span className="truncate">{preset.name}</span>
              {homeDefault === preset.id ? defaultMarker : null}
            </SegmentedControlItem>
          ))}
          {sharedViews.map((view) => {
            const key = sharedViewKey(view)
            return (
              <SegmentedControlItem key={key} value={`${SHARED_VALUE_PREFIX}${key}`} aria-label={view.name} className={cn(VIEW_ITEM_CLASS, 'max-w-56')} title={view.ownerLabel ?? undefined}>
                <Lock className="size-3.5" aria-hidden="true" />
                <span className="truncate">{view.name}</span>
              </SegmentedControlItem>
            )
          })}
        </SegmentedControl>
      ) : null}
      {canCreate ? <NewViewPopover atLimit={atLimit} onCreate={onCreateView} /> : null}
    </div>
  )
}

function NewViewPopover({ atLimit, onCreate }: { atLimit: boolean; onCreate: (name: string) => void }) {
  const t = useT()
  const [open, setOpen] = React.useState(false)
  const [name, setName] = React.useState('')
  const trimmed = name.trim()
  const submit = (event: React.FormEvent) => {
    event.preventDefault()
    if (!trimmed || atLimit) return
    onCreate(trimmed)
    setName('')
    setOpen(false)
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <IconButton type="button" variant="ghost" size="lg" className="text-muted-foreground" aria-label={t('dashboard.v2.views.add')} title={t('dashboard.v2.views.add')}>
          <Plus className="size-4" />
        </IconButton>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-3">
        {atLimit ? (
          <p className="text-sm text-muted-foreground">{t('dashboard.v2.presets.limitReached')}</p>
        ) : (
          <form onSubmit={submit} className="flex items-center gap-2">
            <Input
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={t('dashboard.v2.presets.namePlaceholder')}
              aria-label={t('dashboard.v2.views.add')}
            />
            <Button type="submit" disabled={!trimmed}>{t('dashboard.v2.views.create')}</Button>
          </form>
        )}
      </PopoverContent>
    </Popover>
  )
}
